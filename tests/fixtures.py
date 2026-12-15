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


BASIC_XML = xml("<attributes><divisions>4</divisions></attributes>" + note("C") + note("G", 3))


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
