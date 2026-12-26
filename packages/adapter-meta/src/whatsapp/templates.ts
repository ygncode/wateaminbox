import { type MetaGraphClient, MetaGraphError } from "../core/graph.js";
import { isRecord, optionalString } from "../core/webhook.js";

export interface WhatsAppTemplateButton {
  index: number;
  type: string;
  text: string;
  /** The URL of a `URL` button, with its `{{1}}` placeholder if dynamic. */
  url?: string;
  /** True when the button's URL ends in a variable the sender must fill. */
  needsParameter: boolean;
}

export interface WhatsAppTemplate {
  id?: string;
  name: string;
  language: string;
  category?: string;
  status: string;
  header?: { format: string; text?: string; variables: string[] };
  body: { text: string; variables: string[] };
  footer?: string;
  buttons: WhatsAppTemplateButton[];
  /**
   * False for a template this version cannot send, with the reason. Listed
   * anyway, so an operator sees why an approved template is not offered.
   */
  sendable: boolean;
  unsupportedReason?: string;
}

const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2,4})?$/;
const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const MAX_TEMPLATES = 500;

export function isWhatsAppTemplateName(value: unknown): value is string {
  return typeof value === "string" && TEMPLATE_NAME.test(value);
}

export function isWhatsAppTemplateLanguage(value: unknown): value is string {
  return typeof value === "string" && TEMPLATE_LANGUAGE.test(value);
}

/** The variables a template text asks for, in order, without repeats. */
export function templateVariables(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(VARIABLE)) {
    if (!found.includes(match[1]!)) found.push(match[1]!);
  }
  return found;
}

/** Read one template as Graph returns it. Null when it is unusable. */
export function parseWhatsAppTemplate(value: unknown): WhatsAppTemplate | null {
  if (!isRecord(value)) return null;
  const name = value.name;
  const language = value.language;
  const status = optionalString(value.status, 64);
  if (
    !isWhatsAppTemplateName(name) ||
    !isWhatsAppTemplateLanguage(language) ||
    !status
  ) {
    return null;
  }
  const template: WhatsAppTemplate = {
    id: optionalString(value.id, 64),
    name,
    language,
    category: optionalString(value.category, 64),
    status,
    body: { text: "", variables: [] },
    buttons: [],
    sendable: true,
  };
  const unsupported = (reason: string) => {
    template.sendable = false;
    template.unsupportedReason ??= reason;
  };
  const components = Array.isArray(value.components) ? value.components : [];
  for (const component of components) {
    if (!isRecord(component)) continue;
    const type = optionalString(component.type, 64)?.toUpperCase();
    if (type === "HEADER") {
      const format =
        optionalString(component.format, 32)?.toUpperCase() ?? "TEXT";
      const text = optionalString(component.text, 1024);
      template.header = {
        format,
        text,
        variables: text ? templateVariables(text) : [],
      };
      // A media or location header needs a file or coordinates supplied at
      // send time, which this version has no input for.
      if (format !== "TEXT") unsupported("header_media");
    } else if (type === "BODY") {
      const text = optionalString(component.text, 4096) ?? "";
      template.body = { text, variables: templateVariables(text) };
    } else if (type === "FOOTER") {
      template.footer = optionalString(component.text, 256);
    } else if (type === "BUTTONS") {
      const buttons = Array.isArray(component.buttons) ? component.buttons : [];
      buttons.forEach((button, index) => {
        if (!isRecord(button)) return;
        const buttonType = optionalString(button.type, 32)?.toUpperCase() ?? "";
        const url = optionalString(button.url, 2000);
        const needsParameter =
          buttonType === "URL" && Boolean(url && templateVariables(url).length);
        template.buttons.push({
          index,
          type: buttonType,
          text: optionalString(button.text, 200) ?? "",
          url,
          needsParameter,
        });
        // Copy-code, catalog, flow and one-time-password buttons each need
        // their own parameter shape.
        if (!["QUICK_REPLY", "URL", "PHONE_NUMBER"].includes(buttonType)) {
          unsupported("button_type");
        }
      });
    } else if (type) {
      // Carousels, limited-time offers and the like.
      unsupported("component_type");
    }
  }
  if (!template.body.text && !template.header?.text) unsupported("no_text");
  return template;
}

/**
 * The approved templates of a business account: the first
 * `MAX_TEMPLATES` of them, or with `filter.name` every language of the one
 * template with exactly that name (how a template beyond the first pages is
 * still found).
 */
export async function listWhatsAppTemplates(
  graph: MetaGraphClient,
  accessToken: string,
  wabaId: string,
  filter: { name?: string } = {},
): Promise<WhatsAppTemplate[]> {
  const templates: WhatsAppTemplate[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10 && templates.length < MAX_TEMPLATES; page += 1) {
    const result = await graph.request<{
      data?: unknown;
      paging?: { cursors?: { after?: string }; next?: string };
    }>({
      path: `${wabaId}/message_templates`,
      accessToken,
      query: {
        fields: "id,name,language,status,category,components",
        status: "APPROVED",
        limit: 100,
        name: filter.name,
        after,
      },
    });
    if (!Array.isArray(result.data)) {
      throw new MetaGraphError("invalid_response");
    }
    for (const entry of result.data) {
      const template = parseWhatsAppTemplate(entry);
      // `name` is a substring filter on Graph's side.
      if (template && (!filter.name || template.name === filter.name)) {
        templates.push(template);
      }
    }
    after = result.paging?.next ? result.paging.cursors?.after : undefined;
    if (!after) break;
  }
  return templates;
}

export interface WhatsAppTemplateInput {
  /** Values by variable name (`"1"`, `"2"`, or a named parameter). */
  header?: Readonly<Record<string, string>>;
  body?: Readonly<Record<string, string>>;
  /** Dynamic URL suffix by button index. */
  buttons?: Readonly<Record<string, string>>;
}

export class WhatsAppTemplateInputError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "WhatsAppTemplateInputError";
  }
}

const MAX_PARAMETER_LENGTH = 1024;

/**
 * The order a component's parameters are sent in.
 *
 * Positional parameters carry no name: WhatsApp fills `{{1}}` with the first
 * entry of the array, `{{2}}` with the second, whatever order the text uses
 * them in. A translated template often reorders them ("Bestellung {{2}} für
 * {{1}}"), so the order of appearance - which is right for a form - would
 * swap the values the customer reads. Named parameters are matched by name
 * and keep their order.
 */
export function templateParameterOrder(variables: readonly string[]): string[] {
  const positional = variables.every((variable) => /^\d+$/.test(variable));
  return positional
    ? [...variables].sort((left, right) => Number(left) - Number(right))
    : [...variables];
}

function parameters(
  variables: readonly string[],
  values: Readonly<Record<string, string>> | undefined,
  where: string,
): Record<string, unknown>[] {
  return templateParameterOrder(variables).map((variable) => {
    const value = values?.[variable]?.trim();
    if (!value) {
      throw new WhatsAppTemplateInputError(`${where}_parameter_missing`);
    }
    if (
      value.length > MAX_PARAMETER_LENGTH ||
      // WhatsApp rejects parameters with line breaks, tabs or long runs of
      // spaces; saying so here beats a failed send.
      /[\n\r\t]| {5,}/.test(value)
    ) {
      throw new WhatsAppTemplateInputError(`${where}_parameter_invalid`);
    }
    return /^\d+$/.test(variable)
      ? { type: "text", text: value }
      : { type: "text", parameter_name: variable, text: value };
  });
}

function fill(
  text: string,
  values: Readonly<Record<string, string>> | undefined,
): string {
  return text.replace(VARIABLE, (_match, name: string) => {
    return values?.[name]?.trim() ?? "";
  });
}

/**
 * Build the `template` object of a send request, and the text a person
 * would read, from a template and the values typed for its variables.
 */
export function buildWhatsAppTemplateMessage(
  template: WhatsAppTemplate,
  input: WhatsAppTemplateInput,
): { template: Record<string, unknown>; previewText: string } {
  if (!template.sendable) {
    throw new WhatsAppTemplateInputError(
      `template_unsupported_${template.unsupportedReason ?? "shape"}`,
    );
  }
  const components: Record<string, unknown>[] = [];
  if (template.header?.variables.length) {
    components.push({
      type: "header",
      parameters: parameters(template.header.variables, input.header, "header"),
    });
  }
  if (template.body.variables.length) {
    components.push({
      type: "body",
      parameters: parameters(template.body.variables, input.body, "body"),
    });
  }
  for (const button of template.buttons) {
    if (!button.needsParameter) continue;
    const value = input.buttons?.[String(button.index)]?.trim();
    if (!value)
      throw new WhatsAppTemplateInputError("button_parameter_missing");
    if (value.length > 2000 || /\s/.test(value)) {
      throw new WhatsAppTemplateInputError("button_parameter_invalid");
    }
    components.push({
      type: "button",
      sub_type: "url",
      index: String(button.index),
      parameters: [{ type: "text", text: value }],
    });
  }
  const previewText = [
    template.header?.text ? fill(template.header.text, input.header) : "",
    fill(template.body.text, input.body),
    template.footer ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    template: {
      name: template.name,
      language: { code: template.language },
      ...(components.length ? { components } : {}),
    },
    previewText,
  };
}
