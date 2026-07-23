import React from "react";
import { Tldraw } from "tldraw";
import { useSync } from "@tldraw/sync";
import "tldraw/tldraw.css";

const proto = location.protocol === "https:" ? "wss" : "ws";
const SYNC_URI = `${proto}://${location.host}/connect/main`;

// Pasted/dropped images and files upload to the server's disk.
const assetStore = {
  async upload(_asset, file) {
    const ext = (file.name || "").includes(".")
      ? "." + file.name.split(".").pop()
      : "";
    const id = crypto.randomUUID() + ext;
    const res = await fetch(`/uploads/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: file,
    });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    return { src: `${location.origin}/uploads/${encodeURIComponent(id)}` };
  },
  resolve(asset) {
    return asset.props.src;
  },
};

export default function App() {
  const store = useSync({ uri: SYNC_URI, assets: assetStore });

  if (store.status === "error") {
    return (
      <div style={{ padding: 24, fontFamily: "sans-serif" }}>
        Connection error: {String(store.error?.message || store.error)}
      </div>
    );
  }

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <Tldraw
        store={store}
        deepLinks
        onMount={(editor) => {
          // exposed for agent access (zoom-to-fit, reading shapes, etc.)
          window.editor = editor;
        }}
      />
    </div>
  );
}
