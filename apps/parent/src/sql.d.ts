// SQL files are imported as text (`with { type: "text" }`) and bundled.
declare module "*.sql" {
  const text: string;
  export default text;
}

// The AAC decoder's WebAssembly module is imported as a file path
// (`with { type: "file" }`); `bun build` copies it next to main.js.
declare module "*.wasm" {
  const path: string;
  export default path;
}
