{
  description = "Local browser-based falling-notes piano practice tool with MIDI keyboard support";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (
        pkgs:
        let
          piano-rhythm = pkgs.stdenvNoCC.mkDerivation {
            pname = "piano-rhythm";
            version = "0.1.0";
            src = self;

            nativeBuildInputs = [
              pkgs.makeWrapper
              pkgs.python3
            ];
            nativeInstallCheckInputs = [ pkgs.musescore ];

            dontBuild = true;

            installPhase = ''
              runHook preInstall

              appDir="$out/share/piano-rhythm"
              mkdir -p "$appDir" "$out/bin" "$out/share/applications" "$out/share/icons/hicolor/scalable/apps"

              cp -r piano-rhythm server.py converter.py musescore.py presets.py songs.py static "$appDir/"
              chmod +x "$appDir/piano-rhythm"
              patchShebangs "$appDir/piano-rhythm"
              makeWrapper "$appDir/piano-rhythm" "$out/bin/piano-rhythm" \
                --set-default PIANO_RHYTHM_MSCORE "${pkgs.musescore}/bin/mscore"

              cp static/piano.svg "$out/share/icons/hicolor/scalable/apps/piano-rhythm.svg"

              cat > "$out/share/applications/piano-rhythm.desktop" << 'EOF'
[Desktop Entry]
Type=Application
Name=Piano Rhythm
Comment=Falling-notes piano practice tool with MIDI keyboard support
Exec=piano-rhythm
Icon=piano-rhythm
Terminal=false
Categories=AudioVideo;Music;Education;
EOF

              runHook postInstall
            '';

            doInstallCheck = true;
            installCheckPhase = ''
              runHook preInstallCheck
              export PIANO_RHYTHM_MSCORE="${pkgs.musescore}/bin/mscore"
              test -x "$PIANO_RHYTHM_MSCORE"
              PYTHONPATH="$out/share/piano-rhythm:." python3 -m unittest discover -v -s tests -p "test_*.py"
              runHook postInstallCheck
            '';

            meta = with pkgs.lib; {
              description = "Local falling-notes piano practice tool with MIDI keyboard and MuseScore support";
              homepage = "https://github.com/khimoo/piano-rhythm";
              license = licenses.mit;
              mainProgram = "piano-rhythm";
              platforms = platforms.unix;
            };
          };
        in
        {
          default = piano-rhythm;
          inherit piano-rhythm;
        }
      );

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.default}/bin/piano-rhythm";
        };
      });
    };
}
