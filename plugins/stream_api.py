import asyncio
import json
import logging
import re
from collections import OrderedDict
from aiohttp import web

import info
from TechVJ.bot import multi_clients, work_loads
from TechVJ.server.exceptions import FIleNotFound, InvalidHash
from TechVJ.util.custom_dl import ByteStreamer

stream_routes = web.RouteTableDef()

# Bounded in-memory cache for ffprobe stream metadata: key -> list[dict]
_PROBE_CACHE: OrderedDict[str, list] = OrderedDict()
_CHAPTER_CACHE: OrderedDict[str, list] = OrderedDict()
_PROBE_CACHE_MAX = 256
_STREAMER_CACHE = {}

CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Content-Type",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
}


def _parse_id_and_hash(request: web.Request):
    raw_id = request.match_info["id"]
    match = re.search(r"(\d+)", raw_id)
    if not match:
        raise FIleNotFound
    msg_id = int(match.group(1))
    secure_hash = request.rel_url.query.get("hash") or ""
    return msg_id, secure_hash


async def _validate_media(msg_id: int, secure_hash: str) -> None:
    index = min(work_loads, key=work_loads.get)
    client = multi_clients[index]
    streamer = _STREAMER_CACHE.get(client)
    if streamer is None:
        streamer = ByteStreamer(client)
        _STREAMER_CACHE[client] = streamer
    file_id = await streamer.get_file_properties(msg_id)
    if file_id.unique_id[:6] != secure_hash:
        raise InvalidHash


def _local_stream_url(msg_id: int, secure_hash: str) -> str:
    port = getattr(info, "PORT", "8080")
    return f"http://127.0.0.1:{port}/{msg_id}?hash={secure_hash}"


async def _probe_streams(msg_id: int, secure_hash: str) -> list:
    cache_key = f"{msg_id}:{secure_hash}"
    if cache_key in _PROBE_CACHE:
        _PROBE_CACHE.move_to_end(cache_key)
        return _PROBE_CACHE[cache_key]

    local_url = _local_stream_url(msg_id, secure_hash)
    proc = await asyncio.create_subprocess_exec(
        "ffprobe",
        "-v", "quiet",
        "-print_format", "json",
        "-show_streams",
        "-analyzeduration", "5000000",
        "-probesize", "5000000",
        local_url,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=25)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return []

    if proc.returncode != 0 or not stdout:
        return []

    try:
        data = json.loads(stdout.decode("utf-8", errors="replace"))
        streams = data.get("streams", [])
    except json.JSONDecodeError:
        return []

    _PROBE_CACHE[cache_key] = streams
    if len(_PROBE_CACHE) > _PROBE_CACHE_MAX:
        _PROBE_CACHE.popitem(last=False)
    return streams


async def _stream_ffmpeg(
    request: web.Request,
    cmd: list,
    content_type: str,
) -> web.StreamResponse:
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )

    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": content_type,
            "Cache-Control": "no-store",
            **CORS_HEADERS,
        },
    )
    await response.prepare(request)

    try:
        while True:
            chunk = await proc.stdout.read(65536)
            if not chunk:
                break
            await response.write(chunk)
        await response.write_eof()
    except (ConnectionResetError, asyncio.CancelledError, BrokenPipeError):
        pass
    finally:
        if proc.returncode is None:
            proc.kill()
        try:
            await proc.wait()
        except Exception:
            pass
    return response


@stream_routes.get(r"/api/tracks/{id:\d+}")
async def api_tracks_handler(request: web.Request):
    try:
        msg_id, secure_hash = _parse_id_and_hash(request)
        await _validate_media(msg_id, secure_hash)
        streams = await _probe_streams(msg_id, secure_hash)

        auds_param = request.rel_url.query.get("auds")
        auds_filter = None
        if auds_param:
            auds_filter = {s.strip() for s in auds_param.split(",") if s.strip()}

        result = []
        for s in streams:
            ctype = (s.get("codec_type") or "").lower()
            if ctype not in ("audio", "subtitle"):
                continue
            if ctype == "audio" and auds_filter is not None and str(s.get("index")) not in auds_filter:
                continue
            entry = {
                "index": s.get("index"),
                "codec_type": ctype,
                "codec_name": s.get("codec_name", ""),
                "tags": s.get("tags") or {},
            }
            if s.get("bit_rate"):
                entry["bit_rate"] = s["bit_rate"]
            result.append(entry)

        return web.json_response(
            result,
            headers={"Cache-Control": "private, max-age=3600", **CORS_HEADERS},
        )
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except Exception as e:
        logging.exception("Track probe failed")
        raise web.HTTPInternalServerError(text=str(e))


@stream_routes.get(r"/api/resolutions/{id:\d+}")
async def api_resolutions_handler(request: web.Request):
    try:
        msg_id, secure_hash = _parse_id_and_hash(request)
        await _validate_media(msg_id, secure_hash)
        streams = await _probe_streams(msg_id, secure_hash)

        src_height = 0
        for s in streams:
            if (s.get("codec_type") or "").lower() == "video" and s.get("height"):
                src_height = int(s["height"])
                break

        label = f"Original ({src_height}p)" if src_height else "Original"
        options = [{"label": label, "height": 0}]
        for h in (720, 480, 360, 240):
            if not src_height or h < src_height:
                options.append({"label": f"{h}p", "height": h})

        return web.json_response(
            options,
            headers={"Cache-Control": "private, max-age=3600", **CORS_HEADERS},
        )
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except Exception as e:
        logging.exception("Resolution probe failed")
        raise web.HTTPInternalServerError(text=str(e))


@stream_routes.get(r"/audio/{stream_idx:\d+}/{id:\d+}")
async def audio_stream_handler(request: web.Request):
    try:
        msg_id, secure_hash = _parse_id_and_hash(request)
        await _validate_media(msg_id, secure_hash)
        stream_idx = int(request.match_info["stream_idx"])
        ss = float(request.rel_url.query.get("ss", "0") or 0)
        local_url = _local_stream_url(msg_id, secure_hash)

        cmd = [
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-analyzeduration", "1500000", "-probesize", "1500000",
            "-fflags", "+nobuffer",
        ]
        if ss > 0:
            cmd.extend(["-ss", f"{ss:.3f}"])
        cmd.extend([
            "-i", local_url,
            "-map", f"0:{stream_idx}",
            "-vn", "-sn",
            "-c:a", "aac", "-b:a", "192k", "-ac", "2",
            "-f", "mp4",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            "-frag_duration", "1000000",
            "-flush_packets", "1",
            "pipe:1",
        ])
        return await _stream_ffmpeg(request, cmd, "audio/mp4")
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except Exception as e:
        logging.exception("Audio stream failed")
        raise web.HTTPInternalServerError(text=str(e))


@stream_routes.get(r"/subs/{stream_idx:\d+}/{id:\d+}")
async def subtitle_stream_handler(request: web.Request):
    try:
        msg_id, secure_hash = _parse_id_and_hash(request)
        await _validate_media(msg_id, secure_hash)
        stream_idx = int(request.match_info["stream_idx"])
        ss = float(request.rel_url.query.get("ss", "0") or 0)
        local_url = _local_stream_url(msg_id, secure_hash)

        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error"]
        if ss > 0:
            # -copyts preserves original cue timestamps so WebVTT matches video.currentTime
            cmd.extend(["-ss", f"{ss:.3f}", "-copyts"])
        cmd.extend([
            "-i", local_url,
            "-map", f"0:{stream_idx}",
            "-f", "webvtt",
            "pipe:1",
        ])
        return await _stream_ffmpeg(request, cmd, "text/vtt; charset=utf-8")
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except Exception as e:
        logging.exception("Subtitle stream failed")
        raise web.HTTPInternalServerError(text=str(e))


@stream_routes.get(r"/transcode/{height:\d+}/{id:\d+}")
async def transcode_stream_handler(request: web.Request):
    try:
        msg_id, secure_hash = _parse_id_and_hash(request)
        await _validate_media(msg_id, secure_hash)
        height = int(request.match_info["height"])
        ss = float(request.rel_url.query.get("ss", "0") or 0)
        sub_idx = request.rel_url.query.get("sub")
        audio_idx = request.rel_url.query.get("audio")
        local_url = _local_stream_url(msg_id, secure_hash)

        cmd = [
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-analyzeduration", "1500000", "-probesize", "1500000",
            "-fflags", "+nobuffer",
        ]
        if ss > 0:
            cmd.extend(["-ss", f"{ss:.3f}"])
        cmd.extend(["-i", local_url])

        if sub_idx is not None and sub_idx.isdigit():
            scale_part = f",scale=-2:{height}" if height > 0 else ""
            cmd.extend([
                "-filter_complex", f"[0:v][0:{int(sub_idx)}]overlay=shortest=1{scale_part}[vout]",
                "-map", "[vout]",
            ])
        else:
            cmd.extend(["-map", "0:v:0"])
            if height > 0:
                cmd.extend(["-vf", f"scale=-2:{height}"])

        if audio_idx is not None and audio_idx.isdigit():
            cmd.extend(["-map", f"0:{int(audio_idx)}"])
        else:
            cmd.extend(["-map", "0:a:0?"])

        cmd.extend([
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
            "-crf", "24", "-pix_fmt", "yuv420p",
            "-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
            "-c:a", "aac", "-b:a", "128k", "-ac", "2",
            "-f", "mp4",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            "-frag_duration", "2000000",
            "-flush_packets", "1",
            "pipe:1",
        ])
        return await _stream_ffmpeg(request, cmd, "video/mp4")
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except Exception as e:
        logging.exception("Transcode stream failed")
        raise web.HTTPInternalServerError(text=str(e))


async def _probe_chapters(msg_id: int, secure_hash: str) -> list:
    cache_key = f"{msg_id}:{secure_hash}"
    if cache_key in _CHAPTER_CACHE:
        _CHAPTER_CACHE.move_to_end(cache_key)
        return _CHAPTER_CACHE[cache_key]

    local_url = _local_stream_url(msg_id, secure_hash)
    proc = await asyncio.create_subprocess_exec(
        "ffprobe",
        "-v", "quiet",
        "-print_format", "json",
        "-show_chapters",
        "-analyzeduration", "2000000",
        "-probesize", "2000000",
        local_url,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=20)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return []

    if proc.returncode != 0 or not stdout:
        return []

    try:
        data = json.loads(stdout.decode("utf-8", errors="replace"))
        raw_chapters = data.get("chapters", [])
    except json.JSONDecodeError:
        return []

    chapters = []
    for idx, ch in enumerate(raw_chapters):
        try:
            start = float(ch.get("start_time", 0))
            end = float(ch.get("end_time", start))
        except (TypeError, ValueError):
            continue
        tags = ch.get("tags") or {}
        title = (tags.get("title") or tags.get("TITLE") or f"Chapter {idx + 1}").strip()
        chapters.append({"title": title, "start": round(start, 2), "end": round(end, 2)})

    _CHAPTER_CACHE[cache_key] = chapters
    if len(_CHAPTER_CACHE) > _PROBE_CACHE_MAX:
        _CHAPTER_CACHE.popitem(last=False)
    return chapters


@stream_routes.get(r"/api/skip/{id:\d+}")
async def api_skip_handler(request: web.Request):
    try:
        msg_id, secure_hash = _parse_id_and_hash(request)
        await _validate_media(msg_id, secure_hash)
        chapters = await _probe_chapters(msg_id, secure_hash)

        segments = []
        for ch in chapters:
            t = ch["title"].lower()
            seg_type = None
            label = None
            if any(k in t for k in ("intro", "opening", "title sequence")) or re.match(r"^(?:op|intro)\b", t):
                seg_type, label = "intro", "Skip Intro"
            elif any(k in t for k in ("recap", "previously")):
                seg_type, label = "recap", "Skip Recap"
            elif any(k in t for k in ("credit", "ending", "outro")) or re.match(r"^(?:ed|outro)\b", t):
                seg_type, label = "credits", "Skip Credits"
            elif "preview" in t or "next episode" in t:
                seg_type, label = "preview", "Skip Preview"
            if seg_type and ch["end"] > ch["start"] + 2:
                segments.append({
                    "type": seg_type,
                    "label": label,
                    "start": ch["start"],
                    "end": ch["end"],
                    "skip_to": ch["end"],
                })

        return web.json_response(
            {"segments": segments, "chapters": chapters},
            headers={"Cache-Control": "private, max-age=3600", **CORS_HEADERS},
        )
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except Exception as e:
        logging.exception("Skip/chapter probe failed")
        raise web.HTTPInternalServerError(text=str(e))
