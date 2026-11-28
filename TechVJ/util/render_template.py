import jinja2
import re
from info import *
from TechVJ.bot import TechVJBot
from TechVJ.util.human_readable import humanbytes
from TechVJ.util.file_properties import get_file_ids
from TechVJ.server.exceptions import InvalidHash
import urllib.parse
import logging
import aiohttp


_PREFIX_RE = re.compile(r"^(?:\s*(?:\[[^\]]*\]|\([^)]*@[^)]*\)|【[^】]*】|@\S+)\s*[-_|:]?\s*)+")
_SUFFIX_CUT_RE = re.compile(
    r"(?:^|[.\s_\-\(\[])("
    r"2160p|1080p|720p|480p|360p|240p|4k|8k|"
    r"web-?dl|webrip|hdrip|bluray|blu-ray|bdrip|brrip|dvdrip|hdcam|camrip|hdts|telesync|"
    r"amzn|nf|dsnp|hmax|atvp|imax|"
    r"10bit|8bit|x264|x265|h\.?264|h\.?265|hevc|av1|"
    r"ddp\d*\.?\d*|dd\+|eac3|ac3|dts|truehd|aac\d*\.?\d*|multi|dual[\s._-]?audio|esub|msub"
    r")(?:$|[.\s_\-\)\]])",
    re.IGNORECASE,
)


def clean_display_name(raw_name: str) -> str:
    name = (raw_name or "Media").replace("_", " ").strip()
    name = _PREFIX_RE.sub("", name).strip()
    name = re.sub(r"\.(?:mkv|mp4|avi|mov|webm|flv|wmv|m4v|ts)$", "", name, flags=re.IGNORECASE)
    match = _SUFFIX_CUT_RE.search(name)
    if match and match.start() > 0:
        name = name[:match.start()]
    name = name.rstrip(" .-_([")
    return name or (raw_name or "Media")


async def render_page(id, secure_hash, src=None):
    file_data = await get_file_ids(TechVJBot, int(LOG_CHANNEL), int(id))
    if file_data.unique_id[:6] != secure_hash:
        logging.debug(f"link hash: {secure_hash} - {file_data.unique_id[:6]}")
        logging.debug(f"Invalid hash for message with - ID {id}")
        raise InvalidHash

    src = urllib.parse.urljoin(
        URL,
        f"{id}/{urllib.parse.quote_plus(file_data.file_name)}?hash={secure_hash}",
    )
    download_url = f"{src}&dl=1"

    tag = (file_data.mime_type or "").split("/")[0].strip()
    file_size = humanbytes(file_data.file_size)
    if tag in ["video", "audio"]:
        template_file = "TechVJ/template/req.html"
    else:
        template_file = "TechVJ/template/dl.html"

    with open(template_file, encoding="utf-8") as f:
        template = jinja2.Template(f.read())

    file_name = clean_display_name(file_data.file_name)

    return template.render(
        file_name=file_name,
        file_url=src,
        download_url=download_url,
        file_size=file_size,
        file_unique_id=file_data.unique_id,
    )
