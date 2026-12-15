from io import BytesIO
from zipfile import ZipFile


def note(step, octave=4, duration=4, extra=""):
    return (f"<note><pitch><step>{step}</step><octave>{octave}</octave></pitch>"
            f"<duration>{duration}</duration>{extra}</note>")


def xml(*measures, title="テスト", composer="奏者"):
    rows = "".join(f'<measure number="{i}">{content}</measure>' for i, content in enumerate(measures, 1))
    return (f'<score-partwise xmlns="http://www.musicxml.org/ns/musicxml">'
            f'<work><work-title>{title}</work-title></work>'
            f'<identification><creator type="composer">{composer}</creator></identification>'
            f'<part id="P1">{rows}</part></score-partwise>').encode()


def mxl(score, container=True):
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        if container:
            archive.writestr("META-INF/container.xml", '<container xmlns="urn:test"><rootfiles>'
                             '<rootfile full-path="folder/score"/></rootfiles></container>')
        archive.writestr("folder/score" if container else "folder/score.musicxml", score)
    return stream.getvalue()


def mscz(mscx, container=True, extra=None):
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        if container:
            archive.writestr("META-INF/container.xml", '<container><rootfiles>'
                             '<rootfile full-path="score.mscx"/></rootfiles></container>')
        for name, data in (extra or {}).items():
            archive.writestr(name, data)
        archive.writestr("score.mscx", mscx)
    return stream.getvalue()


def chord(pitch, tpc, kind="quarter", extra="", inside=""):
    return (f"<Chord>{extra}<durationType>{kind}</durationType>"
            f"<Note>{inside}<pitch>{pitch}</pitch><tpc>{tpc}</tpc></Note></Chord>")


def rest(kind="quarter", extra=""):
    return f"<Rest><durationType>{kind}</durationType>{extra}</Rest>"


TIE_START = '<Spanner type="Tie"><Tie/><next><location><measures>1</measures></location></next></Spanner>'
TIE_STOP = '<Spanner type="Tie"><prev><location><measures>-1</measures></location></prev></Spanner>'


def mscx(*staves, version="4.20", title="ワルツ", composer="作曲者"):
    def measure(content):
        length, voices = content if isinstance(content, tuple) else (None, content)
        voices = voices if isinstance(voices, list) else [voices]
        attribute = f' len="{length}"' if length else ""
        return f"<Measure{attribute}>" + "".join(f"<voice>{voice}</voice>" for voice in voices) + "</Measure>"

    body = "".join(f'<Staff id="{i}">' + "".join(map(measure, measures)) + "</Staff>"
                   for i, measures in enumerate(staves, 1))
    return (f'<?xml version="1.0" encoding="UTF-8"?><museScore version="{version}"><Score>'
            f'<Division>480</Division><metaTag name="composer">{composer}</metaTag>'
            f'<metaTag name="workTitle">{title}</metaTag>'
            f'<Part id="1"><Staff id="1"/><Staff id="2"/><trackName>Piano</trackName></Part>'
            f"{body}</Score></museScore>").encode()


BASIC_XML = xml("<attributes><divisions>4</divisions></attributes>" + note("C") + note("G", 3))
BASIC_MSCZ = mscz(mscx([chord(60, 14)], [chord(55, 15)]))


def insert_measure(xml):
    insertion = (b'<measure number="2">'
                 b'<note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration>'
                 b'<voice>1</voice><type>whole</type><staff>1</staff></note>'
                 b'<backup><duration>4</duration></backup>'
                 b'<note><rest/><duration>4</duration><voice>5</voice><type>whole</type><staff>2</staff></note>'
                 b'</measure>')
    for number in (4, 3, 2):
        xml = xml.replace(f'<measure number="{number}">'.encode(), f'<measure number="{number + 1}">'.encode())
    return xml.replace(b'<measure number="3">', insertion + b'<measure number="3">', 1)
