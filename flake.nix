{
  description = "ATor (live-data fork): dev tooling";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { self, nixpkgs }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: {
        # Serves ./docs (from the working tree, so edits show on reload) with
        # fabricated data; falls back to the flake's own copy elsewhere.
        fakedata = pkgs.writeShellApplication {
          name = "fakedata";
          runtimeInputs = [ (pkgs.python3.withPackages (ps: [ ps.duckdb ])) ];
          text = ''
            docs=docs
            if [ ! -f "$docs/index.html" ]; then docs=${self}/docs; fi
            exec python3 ${self}/dev/fakedata.py --docs "$docs" "$@"
          '';
        };
      });

      apps = forAllSystems (pkgs: {
        fakedata = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.fakedata}/bin/fakedata";
        };
      });
    };
}
