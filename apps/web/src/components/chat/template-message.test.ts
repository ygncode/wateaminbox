import { describe, expect, test } from "bun:test";
import type { ChannelTemplate } from "@/lib/api/channel-accounts";
import {
  EMPTY_TEMPLATE_VALUES,
  fillTemplateText,
  isTemplateComplete,
  matchesTemplateQuery,
  templateFields,
  templateKey,
  templatePreview,
  templateSendPayload,
  templateValueProblem,
} from "./template-message";

const TEMPLATE: ChannelTemplate = {
  name: "order_update",
  language: "en_US",
  status: "APPROVED",
  category: "UTILITY",
  header: { format: "TEXT", text: "Order {{1}}", variables: ["1"] },
  body: {
    text: "Hi {{1}}, your order ships on {{2}}.",
    variables: ["1", "2"],
  },
  footer: "Reply STOP to opt out",
  buttons: [
    { index: 0, type: "QUICK_REPLY", text: "Thanks", needsParameter: false },
    {
      index: 1,
      type: "URL",
      text: "Track",
      url: "https://example.com/t/{{1}}",
      needsParameter: true,
    },
  ],
  sendable: true,
};
const PLAIN: ChannelTemplate = {
  name: "hello_world",
  language: "en_US",
  status: "APPROVED",
  body: { text: "Hello World", variables: [] },
  buttons: [],
  sendable: true,
};
const FILLED = {
  header: { "1": " #1042 " },
  body: { "1": "Ada", "2": "Friday" },
  buttons: { "1": "abc123" },
};

describe("template message helpers", () => {
  test("lists the values a template needs in reading order", () => {
    expect(templateFields(TEMPLATE)).toEqual([
      { group: "header", name: "1" },
      { group: "body", name: "1" },
      { group: "body", name: "2" },
      { group: "buttons", name: "1", buttonText: "Track" },
    ]);
    expect(templateFields(PLAIN)).toEqual([]);
    expect(templateKey(TEMPLATE)).toBe("order_update:en_US");
  });

  test("a template with no variables is ready as it is", () => {
    expect(isTemplateComplete(PLAIN, EMPTY_TEMPLATE_VALUES)).toBe(true);
    expect(templateSendPayload(PLAIN, EMPTY_TEMPLATE_VALUES)).toEqual({
      name: "hello_world",
      language: "en_US",
    });
  });

  test("is complete only when every value would be accepted", () => {
    expect(isTemplateComplete(TEMPLATE, EMPTY_TEMPLATE_VALUES)).toBe(false);
    expect(isTemplateComplete(TEMPLATE, FILLED)).toBe(true);
    expect(
      isTemplateComplete(TEMPLATE, {
        ...FILLED,
        body: { "1": "Ada", "2": " " },
      }),
    ).toBe(false);
  });

  test("names the problem with a value the way the server would", () => {
    const body = { group: "body" as const, name: "1" };
    const button = { group: "buttons" as const, name: "0" };
    expect(templateValueProblem(body, "  ")).toBe("empty");
    expect(templateValueProblem(body, "two\nlines")).toBe("lineBreak");
    expect(templateValueProblem(body, "a     b")).toBe("lineBreak");
    expect(templateValueProblem(body, "x".repeat(1025))).toBe("tooLong");
    expect(templateValueProblem(body, "Ada Lovelace")).toBeNull();
    expect(templateValueProblem(button, "has space")).toBe("space");
    expect(templateValueProblem(button, "abc-123")).toBeNull();
  });

  test("previews what the customer will read, keeping unfilled variables visible", () => {
    expect(templatePreview(TEMPLATE, FILLED)).toBe(
      "Order #1042\n\nHi Ada, your order ships on Friday.\n\nReply STOP to opt out",
    );
    expect(templatePreview(TEMPLATE, EMPTY_TEMPLATE_VALUES)).toBe(
      "Order {{1}}\n\nHi {{1}}, your order ships on {{2}}.\n\nReply STOP to opt out",
    );
    expect(fillTemplateText("Hi {{ name }}", { name: "Ada" })).toBe("Hi Ada");
  });

  test("sends trimmed values, grouped as the API expects", () => {
    expect(templateSendPayload(TEMPLATE, FILLED)).toEqual({
      name: "order_update",
      language: "en_US",
      header: { "1": "#1042" },
      body: { "1": "Ada", "2": "Friday" },
      buttons: { "1": "abc123" },
    });
  });

  test("searches by name, wording and language", () => {
    expect(matchesTemplateQuery(TEMPLATE, "")).toBe(true);
    expect(matchesTemplateQuery(TEMPLATE, "ORDER")).toBe(true);
    expect(matchesTemplateQuery(TEMPLATE, "order update")).toBe(true);
    expect(matchesTemplateQuery(TEMPLATE, "ships on")).toBe(true);
    expect(matchesTemplateQuery(TEMPLATE, "en_us")).toBe(true);
    expect(matchesTemplateQuery(TEMPLATE, "invoice")).toBe(false);
  });
});
