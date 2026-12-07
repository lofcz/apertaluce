// The editor a copy is opened in: koda-editor (https://github.com/lofcz/koda), with React, put
// into one file by scripts/build-demo.mjs. The page loads it the first time a copy is changed.
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import ImageEditor from "koda-editor";

/** Opens the picture at the address in "host"; returns what closes it. */
export function openEditor(host, { image, onSave, onCancel, onError }) {
  const root = createRoot(host);
  root.render(
    createElement(ImageEditor, {
      image,
      minHeight: 0,
      ariaLabel: "Editor of the copy",
      options: { theme: "light", locale: "en", export: { type: "image/png", metadata: "strip" } },
      onSave,
      onCancel,
      onError,
      onLoadError: () => onError?.(new Error("the editor could not open the picture")),
    }),
  );
  return () => root.unmount();
}
