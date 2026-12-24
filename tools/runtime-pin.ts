/**
 * The Node.js release NEXUS is meant to run on (NEXUS-08, D3; finding R16). The launcher (tools/launch.ts) runs the copy
 * installed beside the repository only if its node.exe has this SHA-256.
 *
 * Taken on 2026-12-20 from the release's SHASUMS256.txt on nodejs.org, whose OpenPGP signature was checked against the
 * Node.js release keys; the unpacked node.exe also carries a valid Authenticode signature of the OpenJS Foundation.
 * Changing the release means changing this file in a reviewed commit, after the same checks (docs/install.md).
 */
import type { Pin } from "./runtime.ts";

export const RUNTIME_PIN: Pin = {
  node: "24.24.0",
  folder: "node-v24.24.0-win-x64",
  nodeExeSha256: "48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e",
  archiveSha256: "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
  source: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip",
};
