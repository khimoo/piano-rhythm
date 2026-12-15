"""Run python3 -m tests.regenerate_fixtures with MuseScore 4.7.7."""

from pathlib import Path
from tempfile import TemporaryDirectory

from musescore import MuseScore


def main():
    data = Path(__file__).with_name("data")
    musescore = MuseScore()
    with TemporaryDirectory() as temp:
        source = Path(temp) / "fixture.mscz"
        export = Path(temp) / "fixture.mxl"
        musescore.convert(data / "fixture-source.musicxml", source)
        musescore.convert(source, export)
        for path in (source, export):
            (data / path.name).write_bytes(path.read_bytes())


if __name__ == "__main__":
    main()
