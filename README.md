# apertaluce

Keyed, invisible marks for pictures, sound and video that survive re-encoding and editing.
Pure TypeScript, no dependencies; runs in Node, Bun, Deno, browsers and edge runtimes.

A mark says one thing: this content was marked with this key. It carries no payload. Reading
or forging it needs the key. The library works on raw pixels and samples and never touches a
codec: decoding and encoding stay with the host.

Work in progress: numbers and the full API description land with the first release.
