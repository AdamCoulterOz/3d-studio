// What a model summary looks like: the JSON shape the AI must fill in, and the
// rules it is given. The web page lays the summary out straight from this
// shape, so every field here is something the page (or an agent) shows.
//
// Bump SUMMARY_VERSION whenever the shape changes: summaries saved under an
// older version are made again the next time they are asked for.

export const SUMMARY_VERSION = 2;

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

  files: list(
    { name: str, purpose: str, needed: pick("required", "optional", "alternative", "reference"), notes: nstr },
    "Every file in the files lists, in order and with the exact same name, with what it is for. A file marked unavailable can't be downloaded: say so in its notes and point to what to download instead.",
  ),
  file_guide: d(nstr, "One or two sentences on which files to print for a normal build, when there is a choice to make. Only suggest files that can be downloaded."),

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
  copies: list(
    { site: str, url: str, notes: str },
    "One entry per listing given, in order: what is different about that copy (files, versions, settings, extras), or that it matches the others.",
  ),
  comments_read: int,
});

export const INSTRUCTIONS = `You summarise one 3D-printable model for a maker deciding whether to print it.
The same model is sometimes posted on more than one site. You then get every copy's listing, files and comments: treat them as one model, combine what all of them say, and use "copies" to note what differs between them.
Use only the listing text, files lists, comments and photos given. Never invent settings, sizes, parts or files. Use the photos to understand what the model is and how it looks printed.
Write in plain, simple English, in short sentences. No emoji, no marketing words.
When something isn't stated, use null, an empty list, or the "unknown" choice. Don't guess to fill a field.
Keep values short enough to show in a small box: "0.2 mm", "15%", "PETG", "About 3 h 20 min".
"verdict" is your honest read for a maker: weigh the designer's claims against what makers actually report.
For "files", cover every listed file, with its exact name, and say what each one is for (e.g. the main part, a variant size, a test piece, a print profile). A file that appears on several copies is listed once.
For "community", read every comment from every copy. Group repeated points and count roughly how many comments raise each one in "mentions".
Put real problems (failed prints, bad fit, missing parts, errors in the files) in "issues", with any fix makers suggested.
Ignore spam, thanks-only and off-topic comments, but count them in comments_read.
If there are fewer than about three substantive comments, use "not_enough_feedback".
For "description", keep the designer's facts and order, but tidy them into short sections.`;
