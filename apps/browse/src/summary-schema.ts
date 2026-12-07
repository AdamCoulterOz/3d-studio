// What a model summary looks like: the JSON shape the AI must fill in, and the
// rules it is given. The web page lays the summary out straight from this
// shape, so every field here is something the page (or an agent) shows.
//
// Bump SUMMARY_VERSION whenever the shape changes: summaries saved under an
// older version are made again the next time they are asked for.

export const SUMMARY_VERSION = 3;

const str = { type: "string" } as const;
const nstr = { type: ["string", "null"] } as const;
const nint = { type: ["integer", "null"] } as const;
const strs = { type: "array", items: str } as const;
const int = { type: "integer" } as const;
const bool = { type: "boolean" } as const;
const pick = (...values: string[]) => ({ type: "string", enum: values }) as const;
const d = <T extends object>(schema: T, description: string) => ({ ...schema, description });
function obj(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}
function list(properties: Record<string, unknown>, description?: string) {
  return { type: "array", items: obj(properties), ...(description ? { description } : {}) };
}

/** The JSON the summary always has (strict structured output). */
export const SUMMARY_SCHEMA = obj({
  title: d(str, "A clean, plain title: no emoji, no ALL CAPS, no marketing filler, no site or brand tags."),
  tagline: d(str, "One short sentence saying what this is and what it is for."),
  kind: pick(
    "functional_part", "organiser", "tool", "household", "toy_or_game", "decor_or_art", "gadget_or_electronics",
    "printer_upgrade", "wearable_or_cosplay", "miniature", "educational", "test_or_calibration", "other",
  ),

  verdict: obj({
    rating: d(pick("recommended", "good_with_caveats", "mixed", "risky", "not_enough_info"), "Should a maker print this, going by the listing and what makers report?"),
    headline: d(str, "One sentence a maker can act on, e.g. 'Prints well in PETG; scale to 101% for a snug fit.'"),
    reasons: d(strs, "Two to four short reasons behind the rating."),
  }),

  overview: d(str, "Two to four plain sentences: what it is, how it works, who it suits."),
  highlights: d(strs, "Three to six short points about what stands out (features, clever design, variants)."),
  use_cases: strs,
  compatible_with: d(strs, "Named products, systems or sizes it is made to fit, e.g. 'Gridfinity', 'IKEA Skadis', 'Raspberry Pi 5'. Empty when none are named."),

  print: obj({
    difficulty: pick("easy", "moderate", "hard", "unknown"),
    difficulty_reason: nstr,
    materials: d(strs, "Materials the designer or makers say work, e.g. PLA, PETG."),
    recommended_material: nstr,
    nozzle: nstr,
    layer_height: nstr,
    infill: nstr,
    walls: nstr,
    supports: pick("none", "optional", "required", "unknown"),
    supports_note: nstr,
    orientation: nstr,
    bed_adhesion: d(nstr, "Brim, raft or adhesion advice, when stated."),
    print_time: d(nstr, "Total print time, when stated (print profiles often say)."),
    filament_used: d(nstr, "Grams or metres of filament, when stated."),
    colors: pick("single_color", "multicolor_optional", "multicolor_required", "unknown"),
    color_count: nint,
    printed_parts: d(nint, "How many separate pieces are printed for one complete item."),
    plates: d(nint, "How many build plates one complete item takes."),
    print_in_place: pick("yes", "no", "unknown"),
    min_bed_size: d(nstr, "Smallest bed it fits, e.g. '180 x 180 mm', when stated or clear from the sizes given."),
    printer_notes: d(nstr, "Printer-specific notes, e.g. AMS, enclosure, a named printer the profile is for."),
    other_settings: d(strs, "Any other stated settings, one per entry."),
  }),

  build: obj({
    dimensions: d(nstr, "Finished size or fit, when stated."),
    assembly: pick("none", "snap_fit", "glue", "screws", "mixed", "unknown"),
    assembly_steps: d(strs, "Short steps, in order, when the listing or makers explain assembly."),
    hardware: list(
      { item: str, quantity: nstr, required: bool, note: nstr },
      "Screws, magnets, inserts, electronics and other non-printed parts.",
    ),
    tools: d(strs, "Tools needed beyond the printer."),
    post_processing: d(strs, "Sanding, gluing, painting and similar steps, when mentioned."),
  }),

  design: obj({
    designer: nstr,
    customizable: pick("no", "parametric", "source_files", "unknown"),
    source_formats: d(strs, "Editable formats included, e.g. STEP, F3D, SCAD."),
    is_remix: bool,
    remix_note: nstr,
    license: obj({
      name: nstr,
      commercial_use: pick("allowed", "not_allowed", "unknown"),
      remixing: pick("allowed", "not_allowed", "unknown"),
      attribution: pick("required", "not_required", "unknown"),
      plain: d(nstr, "One sentence saying what the licence lets you do."),
    }),
    tags: d(strs, "Up to ten useful tags, lower case, no duplicates."),
  }),

  community: obj({
    overall: pick("positive", "mostly_positive", "mixed", "mostly_negative", "negative", "not_enough_feedback"),
    summary: d(str, "What makers say overall, in two to four sentences."),
    positives: list({ point: str, mentions: int }),
    issues: list({ issue: str, severity: pick("minor", "moderate", "major"), mentions: int, fix: d(nstr, "A fix or workaround makers suggested, if any.") }),
    tips: d(strs, "Practical tips makers shared."),
    questions: list({ question: str, answer: nstr }, "Useful questions makers asked, with the answer given in the replies, if any."),
  }),

  watch_outs: d(strs, "Things to know before printing: common failures, missing parts, size limits, licence limits. Empty when there are none."),
  description: list(
    { heading: nstr, body: str },
    "The designer's description, cleaned up and split into short sections in plain language. Keep the facts; drop filler, emoji and self-promotion.",
  ),
  choosing: d(nstr, "When there is more than one variant: one or two sentences on how to pick between them. Otherwise null."),
  variants: list(
    {
      name: d(str, "A short, plain name for this variant, e.g. 'Original (Pi 4, TC358743)' or 'With screw holes'. Never just a site name."),
      summary: d(str, "One or two sentences: what this variant is and how it differs from the others."),
      best_for: d(nstr, "Who or what this variant suits, when there is a reason to pick it."),
      recommended: d(bool, "True for the one variant most makers should start with; false for every other."),
      listings: d(strs, "The listing keys (as given, like 'printables:119650') this variant comes from. The same variant posted on several sites lists every one."),
      details: list({ label: str, value: str }, "Facts specific to this variant only: boards or parts it fits, size, changes, settings. Short label and value."),
      hardware: d(strs, "Non-printed parts this variant needs, with quantities when stated."),
      watch_outs: d(strs, "Problems or limits that apply to this variant only."),
      files: list(
        { listing: d(str, "The listing key the file is on."), file_id: d(str, "The file's id exactly as listed."), name: d(str, "The file name as listed."), purpose: str, needed: pick("required", "optional", "alternative", "reference"), notes: nstr },
        "This variant's model files (meshes, CAD, zips), with what each is for. Ready-to-print files go under profiles instead.",
      ),
      profiles: list(
        {
          name: d(str, "A short name for the profile, e.g. 'X2D, PETG, 0.2 mm'."),
          listing: d(str, "The listing key the profile is on."),
          printer: d(nstr, "The printer the profile is made for, when stated."),
          material: nstr,
          layer_height: nstr,
          print_time: nstr,
          filament_used: nstr,
          plates: nint,
          notes: d(nstr, "Anything else worth knowing about this profile, e.g. what the plates hold."),
          files: list({ file_id: d(str, "The file's id exactly as listed."), name: d(str, "The file name as listed."), purpose: str }, "The ready-to-print files of this profile: a MakerWorld print profile 3MF, G-code, or a sliced project."),
        },
        "Ready-to-print profiles for this variant (MakerWorld print profiles, G-code, sliced projects).",
      ),
    },
    "The distinct versions of the design, across every listing. Copies of the same thing on several sites are one variant. A listing that offers clearly different versions (e.g. sizes, boards, with or without a part) can be split into several variants. Every listing belongs to at least one variant.",
  ),
  comments_read: int,
});

export const INSTRUCTIONS = `You summarise one 3D-printable model for a maker deciding whether to print it.
The same model is sometimes posted on more than one site. You then get every copy's listing, files and comments: treat them as one model, combine what all of them say, and use "variants" to show the versions and what differs between them.
Use only the listing text, files lists, comments and photos given. Never invent settings, sizes, parts or files. Use the photos to understand what the model is and how it looks printed.
Write in plain, simple English, in short sentences. No emoji, no marketing words.
When something isn't stated, use null, an empty list, or the "unknown" choice. Don't guess to fill a field.
Keep values short enough to show in a small box: "0.2 mm", "15%", "PETG", "About 3 h 20 min".
"verdict" is your honest read for a maker: weigh the designer's claims against what makers actually report.
Each listing has a key like "printables:119650". Use those keys exactly in "listings" and "listing".
For "variants", sort the listings into the distinct versions of the design. Listings that are the same thing posted on several sites make one variant. Remixes that change the design (another board, extra holes, vents, a screen) are their own variants. Put the variant most makers should start with first and mark it recommended.
Cover every listed file, with its listing key, its id exactly as listed and its name. A file several variants need (a shared base, say) goes under each of those variants. Put model files under the variant's "files", ready-to-print files (print profiles, G-code, sliced projects) under its "profiles". A file marked unavailable can't be downloaded: say so in its notes and point to what to download instead.
The overall fields (verdict, overview, print, build, community and so on) describe the model as a whole, across every variant.
For "community", read every comment from every copy. Group repeated points and count roughly how many comments raise each one in "mentions".
Put real problems (failed prints, bad fit, missing parts, errors in the files) in "issues", with any fix makers suggested.
Ignore spam, thanks-only and off-topic comments, but count them in comments_read.
If there are fewer than about three substantive comments, use "not_enough_feedback".
For "description", keep the designer's facts and order, but tidy them into short sections.`;
