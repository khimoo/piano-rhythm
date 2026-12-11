from io import BytesIO
from struct import pack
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


def smf(*tracks, division=480, format_type=None):
    header = b"MThd" + pack(">IHHH", 6, format_type if format_type is not None else int(len(tracks) > 1),
                           len(tracks), division)
    return header + b"".join(b"MTrk" + pack(">I", len(track)) + track for track in tracks)


EOT = bytes.fromhex("00 ff 2f 00")
BASIC_XML = xml("<attributes><divisions>4</divisions></attributes>" + note("C") + note("G", 3))
BASIC_TRACK = bytes.fromhex("00 90 3c 50 83 60 80 3c 00") + EOT
BASIC_MIDI = smf(BASIC_TRACK)
