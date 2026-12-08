"use client";

import { useState } from "react";

// Miniatura de preview con respaldo: si la imagen de terceros ya no existe
// (og:image de un sitio caído), muestra un recuadro neutro en vez del ícono de
// imagen rota.
export function PreviewThumb({ src, className }: { src: string | null; className: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span aria-hidden className={`${className} block bg-surface-2`} />;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} className={`${className} object-cover`} />;
}
