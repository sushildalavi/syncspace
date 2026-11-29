import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]![0] ?? "";
  const last = parts.length > 1 ? (parts.at(-1)![0] ?? "") : "";
  return (first + last).toUpperCase();
}

/** Only same-site relative paths are allowed as post-login destinations. */
export function safeNextPath(value: string | null | undefined, fallback = "/"): string {
  // Browsers drop tabs and newlines from URLs and read "\\" as "/", so "/<tab>/host" would leave the site.
  if (!value || !value.startsWith("/") || [...value].some((char) => char < " " || char === "\\")) {
    return fallback;
  }
  // Resolve it the way the browser will, and require the result to stay a path on this site.
  const base = "https://base.invalid";
  const resolved = new URL(value, base);
  if (resolved.origin !== base || resolved.pathname.startsWith("//")) {
    return fallback;
  }
  return value;
}

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
export function timeAgo(input: string | Date): string {
  const seconds = Math.round((new Date(input).getTime() - Date.now()) / 1000);
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60]
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
  }
  return "just now";
}
