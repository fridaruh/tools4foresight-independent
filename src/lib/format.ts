const relativeFormatter = new Intl.RelativeTimeFormat("es", { numeric: "auto" });
const dateFormatter = new Intl.DateTimeFormat("es-MX", { day: "numeric", month: "short", year: "numeric" });
const longDateFormatter = new Intl.DateTimeFormat("es-MX", {
  day: "numeric",
  month: "long",
  year: "numeric",
});

export function timeAgo(date: Date): string {
  const diffMs = date.getTime() - Date.now();
  const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));

  if (Math.abs(diffDays) < 1) {
    const diffHours = Math.round(diffMs / (1000 * 60 * 60));
    if (diffHours === 0) return "hace un momento";
    return relativeFormatter.format(diffHours, "hour");
  }
  if (Math.abs(diffDays) < 30) return relativeFormatter.format(diffDays, "day");
  return dateFormatter.format(date);
}

export function formatDate(date: Date | string | null): string {
  if (!date) return "—";
  return dateFormatter.format(new Date(date));
}

export function formatLongDate(date: Date | string | null): string {
  if (!date) return "—";
  return longDateFormatter.format(new Date(date));
}

const SOURCE_LABELS: Record<string, string> = {
  single: "enlace suelto",
  list: "lista de enlaces",
  csv: "CSV",
};

/** Cómo entró la señal al banco, en palabras (`single` → "enlace suelto"). */
export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

/**
 * Tooltip de la fecha en que la señal entró al banco. Es exacta (se guarda al
 * agregarla), así que no lleva `~`; lo que sí conviene decir es por dónde entró.
 */
export function addedAtTooltip(addedAt: Date | string, source: string): string {
  return `Entró al banco el ${formatLongDate(addedAt)} (${sourceLabel(source)}).`;
}

export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1).trimEnd() + "…";
}
