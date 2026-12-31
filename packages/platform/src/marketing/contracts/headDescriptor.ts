export type HeadTag =
  | { kind: "meta"; name: string; content: string }
  | { kind: "meta"; property: string; content: string }
  | { kind: "link"; rel: "canonical" | "alternate"; href: string; hrefLang?: string };

export type HeadDescriptor = { htmlLang: string; title: string; tags: HeadTag[]; jsonLd: string | null };
