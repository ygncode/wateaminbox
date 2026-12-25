import type { ChannelTemplate } from "@/lib/api/channel-accounts";

/** The values typed for a template's variables, by where they go. */
export interface TemplateValues {
  header: Record<string, string>;
  body: Record<string, string>;
  /** By button index. */
  buttons: Record<string, string>;
}

export const EMPTY_TEMPLATE_VALUES: TemplateValues = {
  header: {},
  body: {},
  buttons: {},
};

/** One input the sender has to fill before a template can go out. */
export interface TemplateField {
  group: keyof TemplateValues;
  /** The variable name, or the button index for a button. */
  name: string;
  /** The button's own text, for a button field. */
  buttonText?: string;
}

/** Stable identity of a template in a list: a name exists once per language. */
export function templateKey(template: ChannelTemplate): string {
  return `${template.name}:${template.language}`;
}

/** Every value a template needs, in the order a reader meets them. */
export function templateFields(template: ChannelTemplate): TemplateField[] {
  return [
    ...(template.header?.variables ?? []).map((name) => ({
      group: "header" as const,
      name,
    })),
    ...template.body.variables.map((name) => ({
      group: "body" as const,
      name,
    })),
    ...template.buttons
      .filter((button) => button.needsParameter)
      .map((button) => ({
        group: "buttons" as const,
        name: String(button.index),
        buttonText: button.text,
      })),
  ];
}

/**
 * Why a value cannot be sent, or null when it can.
 *
 * Mirrors the server, which mirrors WhatsApp: a variable cannot be empty or
 * span lines, and a link suffix cannot contain spaces. Checked here so the
 * sender is told at the field rather than by a failed send.
 */
export function templateValueProblem(
  field: TemplateField,
  value: string,
): "empty" | "lineBreak" | "space" | "tooLong" | null {
  const trimmed = value.trim();
  if (!trimmed) return "empty";
  if (field.group === "buttons") {
    if (/\s/.test(trimmed)) return "space";
    return trimmed.length > 2000 ? "tooLong" : null;
  }
  if (/[\n\r\t]| {5,}/.test(trimmed)) return "lineBreak";
  return trimmed.length > 1024 ? "tooLong" : null;
}

export function isTemplateComplete(
  template: ChannelTemplate,
  values: TemplateValues,
): boolean {
  return templateFields(template).every(
    (field) =>
      templateValueProblem(field, values[field.group][field.name] ?? "") ===
      null,
  );
}

/** A template text with its variables filled in, or left visible when not. */
export function fillTemplateText(
  text: string,
  values: Record<string, string>,
): string {
  return text.replace(
    /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g,
    (placeholder, name: string) => values[name]?.trim() || placeholder,
  );
}

/** What the customer will read, as far as it is known so far. */
export function templatePreview(
  template: ChannelTemplate,
  values: TemplateValues,
): string {
  return [
    template.header?.text
      ? fillTemplateText(template.header.text, values.header)
      : "",
    fillTemplateText(template.body.text, values.body),
    template.footer ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The request body fragment for a send; only the groups that have values. */
export function templateSendPayload(
  template: ChannelTemplate,
  values: TemplateValues,
) {
  const trimmed = (group: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(group).map(([name, value]) => [name, value.trim()]),
    );
  const fields = templateFields(template);
  const has = (group: keyof TemplateValues) =>
    fields.some((field) => field.group === group);
  return {
    name: template.name,
    language: template.language,
    ...(has("header") ? { header: trimmed(values.header) } : {}),
    ...(has("body") ? { body: trimmed(values.body) } : {}),
    ...(has("buttons") ? { buttons: trimmed(values.buttons) } : {}),
  };
}

/** Case-insensitive match on what an operator would search by. */
export function matchesTemplateQuery(
  template: ChannelTemplate,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    template.name.toLowerCase().includes(needle) ||
    template.name.replace(/_/g, " ").includes(needle) ||
    template.body.text.toLowerCase().includes(needle) ||
    template.language.toLowerCase().includes(needle)
  );
}
