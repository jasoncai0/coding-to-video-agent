/**
 * Curated Motion Graphics Registry (11 deterministic components)
 * Reduces LLM hallucination by assembling pre-verified, safe-area-compliant scene blocks.
 */
export type RegistryComponentId =
  | "hero_kinetic_title"
  | "metric_counter_card"
  | "cta_brand_endcard"
  | "split_feature_showcase"
  | "bar_chart_race"
  | "terminal_code_typing"
  | "quote_spotlight"
  | "timeline_milestone"
  | "logo_grid_marquee"
  | "device_mockup_reveal"
  | "countdown_pulse";

export interface RegistryComponentDef {
  id: RegistryComponentId;
  name: string;
  category: "title" | "data" | "product" | "social_proof" | "cta";
  description: string;
  defaultDurationSec: number;
  supportedVars: string[];
}

export const MOTION_REGISTRY: RegistryComponentDef[] = [
  {
    id: "hero_kinetic_title",
    name: "Hero Kinetic Title",
    category: "title",
    description: "High-impact kinetic headline with brand badge and subtitle reveal",
    defaultDurationSec: 3.5,
    supportedVars: ["headline", "accentColor"],
  },
  {
    id: "metric_counter_card",
    name: "Metric Counter Card",
    category: "data",
    description: "Glassmorphic KPI card with animated numeric callout and label",
    defaultDurationSec: 3.5,
    supportedVars: ["metricValue", "metricLabel", "accentColor"],
  },
  {
    id: "cta_brand_endcard",
    name: "CTA Brand Endcard",
    category: "cta",
    description: "Brand lockup with accent button and action badge",
    defaultDurationSec: 3.0,
    supportedVars: ["ctaText", "accentColor"],
  },
  {
    id: "split_feature_showcase",
    name: "Split Feature Showcase",
    category: "product",
    description: "Two-column feature bullets paired with highlighted visual card",
    defaultDurationSec: 4.0,
    supportedVars: ["featureTitle", "accentColor"],
  },
  {
    id: "bar_chart_race",
    name: "Animated Bar Chart",
    category: "data",
    description: "Deterministic horizontal bar comparison chart driven by timeline progress",
    defaultDurationSec: 4.0,
    supportedVars: ["chartTitle", "accentColor"],
  },
  {
    id: "terminal_code_typing",
    name: "Terminal Code Typing",
    category: "product",
    description: "Developer terminal window with deterministic character-by-character typing",
    defaultDurationSec: 4.0,
    supportedVars: ["codeSnippet", "accentColor"],
  },
  {
    id: "quote_spotlight",
    name: "Quote Spotlight",
    category: "social_proof",
    description: "Editorial pull-quote with accent bar and attribution",
    defaultDurationSec: 3.5,
    supportedVars: ["quoteText", "accentColor"],
  },
  {
    id: "timeline_milestone",
    name: "Timeline Milestone",
    category: "data",
    description: "3-node horizontal milestone progression synced to scene progress",
    defaultDurationSec: 4.0,
    supportedVars: ["milestoneTitle", "accentColor"],
  },
  {
    id: "logo_grid_marquee",
    name: "Partner Logo Grid",
    category: "social_proof",
    description: "Clean 3x2 partner/tech badge grid with staggered entrance",
    defaultDurationSec: 3.5,
    supportedVars: ["accentColor"],
  },
  {
    id: "device_mockup_reveal",
    name: "Device Mockup Reveal",
    category: "product",
    description: "Browser/mobile UI frame rising smoothly inside action-safe bounds",
    defaultDurationSec: 4.0,
    supportedVars: ["headline", "accentColor"],
  },
  {
    id: "countdown_pulse",
    name: "Countdown Pulse",
    category: "title",
    description: "Beat-synced 3-2-1 energetic pulse intro",
    defaultDurationSec: 3.0,
    supportedVars: ["accentColor"],
  },
];

export function searchRegistry(query: string): RegistryComponentDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return MOTION_REGISTRY;
  return MOTION_REGISTRY.filter(
    (c) =>
      c.id.includes(q) ||
      c.name.toLowerCase().includes(q) ||
      c.category.includes(q) ||
      c.description.toLowerCase().includes(q)
  );
}
