// Local development entrypoint for this repository only.
// The source of truth is ../../brepl.ts; `install.sh` copies that file for
// global/project installs. This keeps OpenCode's auto-discovery working without
// maintaining a second copy of the implementation.
export { default } from "../../brepl.ts"
