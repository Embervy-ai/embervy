"""Marks in the archive where the agent wrote an observation into Lore: [obs42 · The first evening].

The same rule as Brain/note-marks.ts; session-to-rag.test.ts compares the two.
"""
import re

WROTE = re.compile(r'^Wrote event (\d+) \(kind=observation\b')
# A date says nothing when leafing through: the archive dates every passage anyway.
DATED = re.compile(r'^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}\.\s?[0-9]{1,2}\.(?:\s?[0-9]{4}|[0-9]{2})?)(?:[, ]+(?:at |um )?(?:[0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?(?:\s?(?:Uhr|h|[ap]m|[AP]M)\b)?|[0-9]{1,2}(?:\.[0-9]{2})?\s?(?:Uhr|h|[ap]m|[AP]M)\b))?(?:\s*\([^()]{0,80}\))?(?:\s*[:,;·]\s*|\s*[–—-]\s+|\s+(?=[(A-Z\u00c0-\u00de])|$)')
END = re.compile(r':\s|\s\(|(?<!\d)\.\s|[!?]\s')

# What JavaScript calls white space. With re.A below, a no-break space would otherwise hide "token =".
SPACE = re.compile(r'[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+')

# The archive must not carry a secret that so far stood only in a tool call.
SECRET_LIKE = re.compile(r"""(?:token|secret|passwor[dt]|kennwort|api[_ -]?key|private[_ -]?key)\w*["']?\s*[=:]"""
                         r"""|(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}""", re.I | re.A)


def note_label(content, entity=None, tags=None):
    text = SPACE.sub(' ', str(content or '')).strip()
    text = re.sub(r'^[★*#\s]+', '', text)
    # Look at the opening as it was written: "Password: x" must not end up as the label "x".
    if SECRET_LIKE.search(text[:200]) or SECRET_LIKE.search(SPACE.sub(' ', str(entity or ''))):
        return ''
    text = re.sub(r'^canon\b[^:]{0,60}:\s*', '', text, flags=re.I)
    text = DATED.sub('', text) or text
    end = END.search(text)
    head = (text[:end.start()] if end else text).strip()
    words = [t for t in tags if isinstance(t, str) and t.strip()][:4] if isinstance(tags, list) else []
    name = entity.strip() if isinstance(entity, str) else ''
    if 3 <= len(head) <= 80:
        label = head
    elif words:
        label = (f'{name}: ' if name else '') + ', '.join(words)
    elif len(text) > 70:
        label = re.sub(r'\s+\S*$', '', text[:70]) + ' …'
    else:
        label = text
    # The tags are not part of the opening checked above.
    label = SPACE.sub(' ', label)
    if SECRET_LIKE.search(label):
        return ''
    return re.sub(r'[\[\] ]+', ' ', label).strip()[:110]


def note_mark(number, content, entity=None, tags=None):
    label = note_label(content, entity, tags)
    return f'[obs{number} · {label}]' if label else f'[obs{number}]'


class NoteMarks:
    """Feed the transcript entries in order; returns the marks a confirmed write leaves."""

    def __init__(self):
        self.calls = {}
        self.seen = set()

    def next(self, entry):
        message = entry.get('message')
        blocks = message.get('content') if isinstance(message, dict) else None
        # Claude Code can write a message a second time under another type: each entry is marked once.
        if entry.get('isSidechain') or not isinstance(blocks, list):
            return []
        marks = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            if block.get('type') == 'tool_use' and re.search(r'(?:^|_)write$', str(block.get('name', ''))):
                args = block.get('input')
                self.calls[block.get('id')] = args if isinstance(args, dict) else {}
            elif block.get('type') == 'tool_result' and block.get('tool_use_id') in self.calls:
                args = self.calls.pop(block['tool_use_id'])
                content = block.get('content')
                if isinstance(content, list):
                    content = '\n'.join(b.get('text', '') for b in content if isinstance(b, dict))
                wrote = WROTE.match(str(content or '').strip())
                if wrote and block.get('is_error') is not True and wrote.group(1) not in self.seen:
                    self.seen.add(wrote.group(1))
                    own = args if args.get('kind') == 'observation' else {}
                    marks.append(note_mark(wrote.group(1), own.get('content'), own.get('entity'), own.get('tags')))
        return marks
