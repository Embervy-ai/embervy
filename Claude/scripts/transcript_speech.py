"""Shared speech selection for transcript exports."""

from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import unicodedata


# Match roomConfig's Unicode letter/number filter and JavaScript string limit.
_JS_WHITESPACE = " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def clean_room_name(value):
    if not isinstance(value, str) or not value.strip(_JS_WHITESPACE):
        return None
    name = ''.join(c for c in value if c in ' _-' or unicodedata.category(c)[0] in 'LN').strip()
    return name.encode('utf-16-le', errors='surrogatepass')[:80].decode('utf-16-le', errors='surrogatepass') or 'Room'


def house_room_names(env=None):
    """Read names and the internal shell handoff bit.

    EMBERVY_ROOMS is parsed as a whole, including any connection fields, but
    only cleaned room names are retained; standalone URLs and tokens are not read.
    """
    if env is None:
        env = os.environ
    single = clean_room_name(env.get('EMBERVY_ROOM_NAME'))
    # The shell supplies only 1 or empty, not a house configuration knob. Like
    # Brain, do not validate URLs or tokens: an extra foreign name is safer than
    # assigning foreign speech to the person.
    if single is None and env.get('_TRANSCRIPT_ROOM_URL_PRESENT') == '1':
        single = 'Room'
    names = {single, clean_room_name(env.get('ROOM_NAME'))}
    try:
        rooms = json.loads(env.get('EMBERVY_ROOMS', ''))
    except (ValueError, TypeError):
        rooms = []
    if isinstance(rooms, list):
        names.update(clean_room_name(room.get('name')) or 'Room' for room in rooms if isinstance(room, dict))
    return names - {None}


def is_room_tool(name):
    return name == "room" or name.endswith("__room")


def is_peer_tool(name):
    return name == "peer" or name.endswith("__peer")


def blocks(entry):
    message = entry.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    return [block for block in content if isinstance(block, dict)] if isinstance(content, list) else []


def queued_command_prompt(entry):
    """Return prompt text from a Claude Code queued_command attachment, or None."""
    if not isinstance(entry, dict) or entry.get("type") != "attachment" or entry.get("isSidechain"):
        return None
    att = entry.get("attachment")
    if not isinstance(att, dict) or att.get("type") != "queued_command":
        return None
    prompt = att.get("prompt")
    if isinstance(prompt, list):
        prompt = "\n".join(
            part.get("text", "") for part in prompt
            if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)
        )
    if not isinstance(prompt, str) or not prompt.strip():
        return None
    return prompt


def normalize_queued_command(entry):
    """Normalize a queued_command attachment into a standard user-shaped entry."""
    prompt = queued_command_prompt(entry)
    if prompt is None:
        return entry
    att = entry.get("attachment") or {}
    ts = entry.get("timestamp") or att.get("timestamp") or ""
    normalized = {
        "type": "user",
        "timestamp": ts,
        "message": {"role": "user", "content": prompt},
        "_queued_command": True,
    }
    # Claude Code marks channel messages and messages from other agents inside the attachment.
    # The shared rule for meta entries keeps the former and leaves out the latter.
    if entry.get("isMeta") is True or att.get("isMeta") is True:
        normalized["isMeta"] = True
    if entry.get("uuid"):
        normalized["uuid"] = entry["uuid"]
    return normalized


_CHANNEL_MSG_ID_RE = re.compile(r'\bmessage_id="([^"]+)"')


def _parse_iso_epoch(ts):
    if not isinstance(ts, str) or not ts.strip():
        return None
    try:
        return datetime.fromisoformat(ts.strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _split_channel_blocks(content):
    """Return list of (opening_tag, start_idx, end_idx) for top-level <channel> wrappers."""
    blocks_out = []
    depth = 0
    block_start = 0
    opening = ""
    for tag in re.finditer(r'</?channel\b[^>]*>', content):
        if tag.group().startswith('</'):
            if depth:
                depth -= 1
                if not depth:
                    blocks_out.append((opening, block_start, tag.end()))
        else:
            if not depth:
                block_start = tag.start()
                opening = tag.group()
            depth += 1
    if depth:
        blocks_out.append((opening, block_start, len(content)))
    return blocks_out


def _channel_message_ids(content):
    ids = []
    for head, _, _ in _split_channel_blocks(content):
        m = _CHANNEL_MSG_ID_RE.search(head)
        if m:
            ids.append(m.group(1))
    return ids


def _filter_duplicate_channel_blocks(content, seen_ids):
    """Remove only top-level <channel> spans whose message_id is in seen_ids, keeping surrounding text."""
    spans = _split_channel_blocks(content)
    if not spans:
        return content, []
    out_parts = []
    kept_ids = []
    pos = 0
    for head, start_idx, end_idx in spans:
        m = _CHANNEL_MSG_ID_RE.search(head)
        mid = m.group(1) if m else None
        if mid and mid in seen_ids:
            out_parts.append(content[pos:start_idx])
            pos = end_idx
            continue
        out_parts.append(content[pos:end_idx])
        pos = end_idx
        if mid:
            kept_ids.append(mid)
    out_parts.append(content[pos:])
    return "".join(out_parts).strip(), kept_ids


def _dedup_norm_text(content):
    stripped = strip_transcript_tags(content)
    stripped = re.sub(r'</?channel\b[^>]*>', '', stripped)
    return re.sub(r'\s+', ' ', stripped).strip()


def _user_text_content(entry):
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [
            block.get("text", "") for block in content
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
        ]
        return "\n".join(parts) if parts else None
    return None


def _timestamps_close(ep_a, ep_b, window_sec=15.0, allow_missing=False):
    if ep_a is None or ep_b is None:
        return allow_missing
    return abs(ep_a - ep_b) <= window_sec


def _suppress_user_text(entry):
    """Keep a regular user record as a turn boundary for gateway hash matching without re-emitting its speech."""
    msg = dict(entry.get("message") or {})
    msg["content"] = ""
    return {**entry, "message": msg, "_dedup_suppressed": True}


def normalize_transcript_entries(raw_entries):
    """Filter sidechains, normalize queued_command attachments, and deduplicate queued/regular pairs."""
    out = []
    seen_queued_ids = set()
    seen_user_ids = set()
    # [[norm_text, epoch, assistant_seen, msg_ids_set]] for queued_commands not yet matched against a regular user record
    pending_queued = []
    recent_regular = None  # (norm_text, epoch) of immediately preceding regular user (cleared on assistant)

    for entry in raw_entries:
        if not isinstance(entry, dict) or entry.get("isSidechain", False):
            continue
        if queued_command_prompt(entry) is not None:
            norm = normalize_queued_command(entry)
            content = norm["message"]["content"]
            ids = _channel_message_ids(content)
            ntext = _dedup_norm_text(content)
            ep = _parse_iso_epoch(norm.get("timestamp"))
            if ids:
                filtered, kept_ids = _filter_duplicate_channel_blocks(content, seen_user_ids | seen_queued_ids)
                if not filtered.strip():
                    continue
                if filtered != content:
                    norm = {**norm, "message": {**norm["message"], "content": filtered}}
                seen_queued_ids.update(kept_ids)
                if ntext:
                    pending_queued.append([ntext, ep, 0, set(kept_ids)])
            else:
                if ntext and recent_regular and recent_regular[0] == ntext and _timestamps_close(ep, recent_regular[1], allow_missing=True):
                    recent_regular = None
                    continue
                if ntext:
                    pending_queued.append([ntext, ep, 0, set()])
            if len(pending_queued) > 20:
                pending_queued.pop(0)
            out.append(norm)
            continue

        if real_user(entry):
            content = _user_text_content(entry)
            if isinstance(content, str):
                ids = _channel_message_ids(content)
                ntext = _dedup_norm_text(content)
                ep = _parse_iso_epoch(entry.get("timestamp"))
                suppressed = False
                if ids and any(mid in seen_queued_ids for mid in ids):
                    matched_ids = {mid for mid in ids if mid in seen_queued_ids}
                    pending_queued = [item for item in pending_queued if not (item[3] & matched_ids)]
                    filtered, kept_ids = _filter_duplicate_channel_blocks(content, seen_queued_ids)
                    seen_user_ids.update(kept_ids)
                    if not filtered.strip():
                        out.append(_suppress_user_text(entry))
                        suppressed = True
                    else:
                        entry = {**entry, "message": {**(entry.get("message") or {}), "content": filtered}}
                        ids = kept_ids
                        ntext = _dedup_norm_text(filtered)
                elif ids:
                    seen_user_ids.update(ids)
                if not suppressed and ntext:
                    matched_idx = None
                    for idx, (q_text, q_ep, asst_seen, q_ids) in enumerate(pending_queued):
                        if q_text != ntext:
                            continue
                        # Two distinct explicit message_ids are guaranteed distinct messages (never dedup by text).
                        if ids and q_ids:
                            continue
                        # A queued_command flush happens either immediately (asst_seen==0) or at the end
                        # of the single active turn (asst_seen==1, strictly within 15s when timestamps exist).
                        if asst_seen == 0 and _timestamps_close(ep, q_ep, allow_missing=True):
                            matched_idx = idx
                            break
                        if asst_seen == 1 and _timestamps_close(ep, q_ep, allow_missing=False):
                            matched_idx = idx
                            break
                    if matched_idx is not None:
                        pending_queued.pop(matched_idx)
                        out.append(_suppress_user_text(entry))
                        continue
                    # Only a non-task user message resets pending_queued / recent_regular.
                    if not re.fullmatch(r'<task-notification\b[^>]*>.*?</task-notification>', ntext, re.DOTALL):
                        pending_queued.clear()
                        recent_regular = (ntext, ep)
                if suppressed:
                    continue
            out.append(entry)
            continue

        if entry.get("type") == "assistant":
            recent_regular = None
            for item in pending_queued:
                item[2] += 1
        out.append(entry)

    return out


def real_user(entry):
    return entry.get("type") == "user" and not entry.get("_queued_command") and not any(
        block.get("type") == "tool_result" for block in blocks(entry)
    )


AUTOMATIC_PROMPT = re.compile(r'^\s*(?:\[silent\]\s*)?\[gateway(?::[a-z-]+)?\]|^\s*\[system:cache-ping\]')
CONTINUATION_NOTICE = '[Your previous response had no visible output. Please continue and produce a user-visible response.]'


def strip_transcript_tags(text, reminders_only=False):
    tags = ('system-reminder',) if reminders_only else (
        'system-reminder', 'local-command-caveat', 'local-command-stdout',
        'command-name', 'command-message', 'command-args',
    )
    for tag in tags:
        text = re.sub(rf'<{tag}>.*?</{tag}>', '', text, flags=re.DOTALL)
    return text.strip()


def result_text(result):
    content = (result or {}).get("content", "")
    if isinstance(content, list):
        content = "\n".join(part.get("text", "") for part in content
                            if isinstance(part, dict) and isinstance(part.get("text"), str))
    return content if isinstance(content, str) else ""


def not_delivered(result):
    """A send the tool itself reported as failed reached nobody. Without a result the send stays,
    since an interrupted turn may still have delivered it."""
    if not result:
        return False
    return bool(result.get("is_error")) or re.match(
        r'\s*(?:error\b|failed\b|failure\b|NOT (?:delivered|sent)\b)', result_text(result), re.IGNORECASE) is not None


def is_channel_message(content):
    # A channel notification starts with its wrapper; a meta entry that only quotes one is not a message.
    return isinstance(content, str) and re.match(
        r'\s*(?:<system-reminder>.*?</system-reminder>\s*)*<channel\b', content, re.DOTALL) is not None


def user_speech(entry, user_label=None, room_names=None):
    """Return inbound speaker/text pairs without choosing an export format."""
    entry = normalize_queued_command(entry)
    message = entry.get('message')
    if entry.get('type') != 'user' or not isinstance(message, dict) or message.get('role') != 'user':
        return []
    content = message.get('content')
    if not isinstance(content, str):
        return []
    # Claude Code marks channel messages as meta too; only meta without a channel is harness noise.
    if entry.get('isMeta') is True and not is_channel_message(content):
        return []
    if user_label is None:
        user_label = os.environ.get('USER_LABEL', 'User')
    if room_names is None:
        room_names = house_room_names()
    content = strip_transcript_tags(content)
    bodies = []
    depth = 0
    start = 0
    opening = ''
    # Balance real wrappers so a nested closing tag cannot truncate the body.
    for tag in re.finditer(r'</?channel\b[^>]*>', content):
        if tag.group().startswith('</'):
            if depth:
                depth -= 1
                if not depth:
                    bodies.append((opening, content[start:tag.start()]))
        else:
            if not depth:
                start = tag.end()
                opening = tag.group()
            depth += 1
    if depth:
        bodies.append((opening, content[start:]))
    if bodies:
        bodies = [(head, re.sub(r'</?channel\b[^>]*>', '', body)) for head, body in bodies
                  # A scheduled prompt is the installation's own, whatever its words.
                  if not re.search(r'\bkind="scheduled"', head)]
    else:
        bodies = [('', content)]
    pairs = []
    interruption = r'\[Request interrupted by user(?: for tool use)?\](?: for tool use)?'
    hook = r'(?:Stop hook feedback:|(?:PreToolUse|PostToolUse):[^\r\n]*\bhook error\b)'
    task = re.compile(r'(<task-notification\b[^>]*>.*?</task-notification>)', re.DOTALL)
    for head, body in bodies:
        # The channel names a room message as such, even where no room name is configured.
        in_room = re.search(r'\bkind="room"', head) is not None
        body = body.strip()
        if not body or body == CONTINUATION_NOTICE or AUTOMATIC_PROMPT.match(body) or re.match(hook, body):
            continue
        for part in task.split(body):
            part = part.strip()
            if task.fullmatch(part):
                summary = ''
                for field in ('summary', 'status'):
                    match = re.search(rf'<{field}\b[^>]*>(.*?)</{field}>', part, re.DOTALL)
                    if match:
                        summary = ' '.join(re.sub(r'<[^>]*>', '', match.group(1)).split())
                        if summary:
                            break
                summary = summary or 'A background task changed state.'
                pairs.append(('System', summary if len(summary) <= 240 else summary[:239] + '…'))
                continue
            if re.match(hook, part):
                continue
            part = ''.join(line for line in part.splitlines(keepends=True)
                           if not re.fullmatch(interruption, line.strip()) and not re.match(hook, line.lstrip())).strip()
            if not part or part == CONTINUATION_NOTICE or AUTOMATIC_PROMPT.match(part):
                continue
            prefix = re.match(r'^\[([^\]/\r\n]+)/([^\]/\r\n]+)\]', part)
            speaker = user_label
            if prefix and (prefix.group(1) == 'Direct' or prefix.group(1) in room_names or in_room):
                speaker = prefix.group(2).strip() or user_label
            pairs.append((speaker, part))
    return pairs


def app_tool_names():
    library = Path(__file__).resolve().parents[2] / "shared/scripts/legacy-names.sh"
    try:
        result = subprocess.run(
            ["bash", "-c", '. "$1"; embervy_app_tool_names reply send voice_reply email', "speech", str(library)],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10,
        )
        return set(result.stdout.decode("utf-8").split())
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return {"mcp__app__" + tool for tool in ("reply", "send", "voice_reply", "email")}


def utf8_bytes(text):
    """Half an emoji becomes U+FFFD, as in the app; Python alone would write a question mark."""
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace").encode("utf-8")


class TranscriptSpeech:
    def __init__(self):
        names = app_tool_names()
        self.gateway_tools = {name for name in names if not name.endswith("__email")}
        self.reply_tools = set(filter(None, os.environ.get(
            "REPLY_TOOL_NAMES", ",".join(name for name in names if name.endswith(("__reply", "__send")))
        ).split(","))) | {name for name in names if name.endswith("__voice_reply")}
        self.email_tools = set(filter(None, os.environ.get(
            "EMAIL_TOOL_NAMES", ",".join(name for name in names if name.endswith("__email"))
        ).split(",")))
        state = Path(os.environ.get("EMBERVY_GATEWAY_STATE_DIR") or
                     str(Path(os.environ.get("EMBERVY_HOME") or "/opt/embervy") / "state"))
        self.uuids = self.read_log(state / "gateway-sent-uuids.log")
        self.hashes = self.read_log(state / "gateway-sent-hashes.log")
        data = Path(os.environ.get("EMBERVY_APP_DATA_DIR") or
                    str(Path(os.environ.get("EMBERVY_HOME") or "/opt/embervy") / "Claude/app/data"))
        self.outbox = self.read_outbox(data / "email-outbox.jsonl")

    @staticmethod
    def read_outbox(path):
        outbox = {}
        try:
            with path.open(encoding="utf-8") as source:
                for line in source:
                    try:
                        mail = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(mail, dict) and isinstance(mail.get("id"), str):
                        outbox[mail["id"]] = mail
        except (OSError, UnicodeError):
            return {}
        return outbox

    def render_email(self, block, result):
        if result.get("is_error"):
            return ""
        content = result.get("content", "")
        if isinstance(content, list):
            content = "\n".join(part.get("text", "") for part in content
                                if isinstance(part, dict) and part.get("type") == "text"
                                and isinstance(part.get("text"), str))
        match = re.match(r"\A\[Email outgoing\] id=(\S+) status=(\w+)(?=\s|$)",
                         content if isinstance(content, str) else "")
        mail_id, status = match.groups() if match else (None, None)
        if status == "failed":
            return ""
        mail = self.outbox.get(mail_id)
        sent = (mail.get("status") == "sent" or bool(mail.get("sent_at"))) if mail is not None else status == "sent"
        if mail is not None and mail.get("status") == "failed" and not sent:
            return ""
        data = mail if mail is not None else block.get("input") or {}
        to, subject, body = (data.get(key, "") for key in ("to", "subject", "body"))
        if sent:
            return f"[Email to {to}]\nSubject: {subject}\n\n{body}"
        to, subject = (" ".join(str(value).split()) for value in (to, subject))
        return f"[Mail draft to {to}: {subject}, not sent]"

    @staticmethod
    def read_log(path):
        try:
            return set(path.read_text(encoding="utf-8").splitlines()) - {""}
        except (OSError, UnicodeError):
            return set()

    def delivered_plain(self, turn):
        # Match the gateway's whole-turn scan, not individual assistant records.
        if not turn or not real_user(turn[0]):
            return False
        tail = turn[1:]
        ok = {block.get("tool_use_id") for entry in tail for block in blocks(entry)
              if block.get("type") == "tool_result" and not not_delivered(block)}
        content = (turn[0].get("message") or {}).get("content")
        user = "\n".join(block.get("text", "") for block in blocks(turn[0])
                         if block.get("type") == "text") if isinstance(content, list) else (content or "")
        room_turn = bool(re.search(r'<channel\b[^>]*\bkind="room"[^>]*>', user))
        room_delivered = room_turn and any(
            block.get("type") == "tool_use" and is_room_tool(str(block.get("name", "")))
            and block.get("id") and block.get("id") in ok
            for entry in tail for block in blocks(entry)
        )
        delivered, undelivered, plain = [], [], []
        uuid = ""
        for entry in tail:
            for block in blocks(entry):
                if block.get("type") == "tool_use" and block.get("name") in self.gateway_tools:
                    text = str((block.get("input") or {}).get("text") or "").strip()
                    target = delivered if block.get("id") and block.get("id") in ok else undelivered
                    if text and text not in target:
                        target.append(text)
            if entry.get("type") == "assistant":
                uuid = entry.get("uuid") or uuid
                for block in blocks(entry):
                    if block.get("type") == "text" and block.get("text", "").strip():
                        plain.append(block["text"].strip())
        # OWED sends contain only missing replies, never the surrounding terminal prose.
        if delivered or room_delivered or any("[still]" in text for text in plain):
            return False
        missing = [text for text in undelivered if text not in delivered]
        composed = "\n\n".join(missing + plain)
        return bool(plain) and (uuid in self.uuids or
                               hashlib.sha256(utf8_bytes(composed)).hexdigest() in self.hashes)

    def render(self, entry, delivered_plain=False, results=None, owed_delivered=False):
        if entry.get("type") != "assistant" or (entry.get("message") or {}).get("role") != "assistant":
            return ""
        parts = []
        for block in blocks(entry):
            if block.get("type") == "text" and delivered_plain:
                text = block.get("text", "").strip()
                if text:
                    parts.append(f"[App] {text}")
            elif block.get("type") == "tool_use":
                name = str(block.get("name", ""))
                data = block.get("input") or {}
                if not isinstance(data, dict):
                    continue
                text = str(data.get("text") or "").strip()
                # A failed send reached nobody, unless the reply gateway resent it for this turn.
                failed = not_delivered((results or {}).get(block.get("id")))
                if failed and not (name in self.reply_tools and (owed_delivered or delivered_plain)) and \
                        (name in self.reply_tools or is_room_tool(name) or is_peer_tool(name)):
                    continue
                if name in self.reply_tools and text:
                    parts.append(f"[App] {text}")
                elif name in self.email_tools:
                    email = self.render_email(block, (results or {}).get(block.get("id"), {}))
                    if email:
                        parts.append(email)
                elif is_room_tool(name) and text:
                    parts.append(f"[Room] {text}")
                elif is_peer_tool(name) and text:
                    to = str(data.get("to") or "").strip()
                    parts.append(f"[Direct/{to}] {text}" if to else f"[Direct] {text}")
        return "\n\n".join(parts)

    def entries(self, entries):
        entries = normalize_transcript_entries(entries)
        results = {block["tool_use_id"]: block for entry in entries for block in blocks(entry)
                   if block.get("type") == "tool_result" and block.get("tool_use_id")}
        turn = []
        for entry in entries:
            if real_user(entry) and turn:
                yield from self.turn_entries(turn, results)
                turn = []
            turn.append(entry)
        yield from self.turn_entries(turn, results)

    def owed_delivered(self, turn):
        """The gateway resends replies whose tool call failed (OWED) and records the send."""
        if not turn or not real_user(turn[0]):
            return False
        ok = {block.get("tool_use_id") for entry in turn[1:] for block in blocks(entry)
              if block.get("type") == "tool_result" and not not_delivered(block)}
        delivered, undelivered, uuid = [], [], ""
        for entry in turn[1:]:
            for block in blocks(entry):
                if block.get("type") == "tool_use" and block.get("name") in self.gateway_tools:
                    text = str((block.get("input") or {}).get("text") or "").strip()
                    target = delivered if block.get("id") and block.get("id") in ok else undelivered
                    if text and text not in target:
                        target.append(text)
            if entry.get("type") == "assistant":
                uuid = entry.get("uuid") or uuid
        missing = [text for text in undelivered if text not in delivered]
        return bool(missing) and (uuid in self.uuids or
                                  hashlib.sha256(utf8_bytes("\n\n".join(missing))).hexdigest() in self.hashes)

    def turn_entries(self, turn, results=None):
        delivered = self.delivered_plain(turn)
        owed = self.owed_delivered(turn)
        for entry in turn:
            yield entry, self.render(entry, delivered, results, owed)
