import type { McpAudience } from "./audiences.ts";

const SHARED = [
  "slug",
  "card_title",
  "card_headline",
  "card_subline",
  "card_subline_long",
  "one_liner",
  "hook",
  "full_story",
  "cause",
  "category",
  "secondary_categories",
  "location",
  "country",
  "published_date",
  "event_date",
  "lister_type",
  "lister_name",
  "charity_name",
  "charity_location",
  "charity_reg_number",
  "charity_register_name",
  "charity_website",
  "charity_description",
  "charity_established_year",
  "charity_registered_year",
] as const;

/** The story fields a get tool may return, per audience. A field the export carries reaches nobody until named here. */
export const MCP_STORY_FIELDS: Record<McpAudience, readonly string[]> = {
  creators: [
    ...SHARED,
    "creative_direction",
    "production_support",
    "creator_tags",
  ],
  brands: [...SHARED, "brand_direction", "brand_subline"],
};

/** Export fields no tool returns: presentation columns that tell an assistant nothing. */
export const MCP_UNSERVED_FIELDS: readonly string[] = [
  "id",
  "rank",
  "charity_logo_url",
];
