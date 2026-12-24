import { describe, expect, it } from "vitest";
import { MCP_AUDIENCES, MCP_AUDIENCE_CONFIG } from "../src/audiences";
import { MCP_STORY_FIELDS, MCP_UNSERVED_FIELDS } from "../src/publicFields";
import { runTool, type FeedStory } from "../src/tools";

describe("the story field list", () => {
  it("keeps each audience's own fields out of the other's list", () => {
    for (const field of ["brand_direction", "brand_subline"]) {
      expect(MCP_STORY_FIELDS.creators).not.toContain(field);
      expect(MCP_STORY_FIELDS.brands).toContain(field);
    }
    for (const field of ["creative_direction", "production_support", "creator_tags"]) {
      expect(MCP_STORY_FIELDS.brands).not.toContain(field);
      expect(MCP_STORY_FIELDS.creators).toContain(field);
    }
  });

  it.each(MCP_AUDIENCES)("%s: no field is both served and unserved", (audience) => {
    expect(MCP_STORY_FIELDS[audience].filter((f) => MCP_UNSERVED_FIELDS.includes(f))).toEqual([]);
  });

  it.each(MCP_AUDIENCES)("%s: the get tool returns the listed fields and nothing else", (audience) => {
    const unlisted = ["source_url", "person_name", "internal_note", ...MCP_UNSERVED_FIELDS];
    const everyField = [...MCP_STORY_FIELDS.creators, ...MCP_STORY_FIELDS.brands, ...unlisted];
    const story = {
      ...Object.fromEntries(everyField.map((f) => [f, `value of ${f}`])),
      slug: "a-story",
      country: "US",
    } as FeedStory;
    const out = runTool(audience, MCP_AUDIENCE_CONFIG[audience].getTool, { slug: "a-story" }, {
      version: 1,
      audience,
      generated_at: "2026-10-19T08:00:00Z",
      count: 1,
      stories: [story],
    });
    if (!out.ok) throw new Error(out.message);
    const result = out.result as Record<string, unknown>;
    for (const field of unlisted) expect(result).not.toHaveProperty(field);
    expect(Object.keys(result).sort()).toEqual([...MCP_STORY_FIELDS[audience], "url", "title"].sort());
    expect(result.full_story).toBe("value of full_story");
  });

  it.each(MCP_AUDIENCES)("%s: search matches no field outside the list", (audience) => {
    const story = { slug: "a-story", card_title: "A title", person_name: "Zebedee", internal_note: "Zebedee" };
    const feed = { version: 1, audience, generated_at: "2026-10-19T08:00:00Z", count: 1, stories: [story] };
    const out = runTool(audience, MCP_AUDIENCE_CONFIG[audience].searchTool, { query: "zebedee" }, feed);
    expect(out).toMatchObject({ ok: true, resultCount: 0 });
  });
});
