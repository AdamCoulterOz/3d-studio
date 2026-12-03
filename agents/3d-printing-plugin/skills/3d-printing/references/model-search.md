# Finding models

The `models` MCP server (model search) searches Printables, MakerWorld and Thingiverse together. Use it whenever the person wants to find, compare or download a model, rather than guessing at site URLs.

Pick models for how well they are engineered, not for how popular they are. Likes, downloads and makes show that people looked at or printed a model. They don't show that it works. Use popularity only to break a tie and to judge how much the comments can tell you.

## Tools

1. `search_models` with a short query. Add `sites`, `sort` (`relevance`, `popular`, `newest`, `downloads`) or `free_only` when the person asks. Each result has `site`, `id`, `url`, `title`, `author`, `license`, `paid`, a thumbnail and `stats` (`likes`, `downloads`, `makes`, `comments`, `collections`, whichever the site gives). The `sites` list says if a site failed, needs a sign-in, or was `blocked` by bot protection. Mention a missing site instead of quietly leaving it out. Use the `next` cursor for more. Try two or three wordings, because the best-engineered model is often not the top hit.
2. `get_model` (by `site` + `id`, or any model page `url` the person pastes) for `description`, `tags`, `category`, `images`, `videos`, `remixOf`, `printSettings` and `extra`.
   - `remixOf` lists the models this one was remixed **from**. The service does not list remixes made from this model. To find those, search for the title plus words like "remix", "fix" or "v2".
   - MakerWorld images captioned `real-life photo` are photos of a real print. The others are usually renders. MakerWorld `extra` can include `bom` (parts list), `guides`, `staffPick` and `printProfiles`. Printables `extra` can include `authorship` and a `pdf` guide. `printSettings` holds the author's print time, weight and multi-material notes when the site gives them.
3. `view_images` to actually look at the pictures before recommending a model. Pass `indexes` to pick which ones (up to 8). It also returns any video links.
4. `list_comments` to see what makers reported. Every comment has `text`, `likes`, `created` and replies where the site gives them. MakerWorld comments also carry a `rating` and maker photo `images`. Printables and Thingiverse comments have no ratings or photos. Page through with `next` until you have read them all, or at least the 40 newest on a busy model.
5. `list_model_files` for the files. `kind` is `model` (STL/3MF/STEP…), `profile` (a MakerWorld 3MF project with plates and settings), `gcode`, `pack` (zip) or `other`. MakerWorld profile `details` give `printTime`, `weightGrams`, `plates`, `needsAms`, `filaments`, `downloads`, `rating` and `default`. Printables G-code `details` give `printDuration`, `layerHeight`, `nozzle` and `weight`. A `note` often says which part a file is or which folder it sits in.
6. `site_status` when a site says it needs a sign-in. It gives the web page address. Ask the person to sign in there. Never ask them to paste a password or token into chat.
7. `summarize_model` for a structured summary of one model: a clean description, print settings, what each file is for, and what the community says (positives, issues with fixes, tips), drawn from every comment. It is cached until the model's title, description or files change, so it's cheap to call again. It needs the ChatGPT sign-in on the web page (https://models.adamcoulter.au). Still look at the images and the key comments yourself before recommending a model.

## Handing a file to the printer service

1. Call `get_download_link` right before importing, because MakerWorld links expire after about 5 minutes.
2. Call the printer service's `workspace_import_file` with `source_url` set to that link and `filename` set to the returned filename, in the workspace you'll slice in.
3. Carry on with the normal slicing and inspection workflow in [workflow.md](workflow.md).

`download_file` returns the bytes inline (25 MB cap). Use it only when you need to inspect a file yourself.

## Judging engineering quality

### 1. Write the acceptance criteria first

Before searching, turn the request into a short list of things the part must do. Make each one checkable, with a number where you can: sizes it must fit, the load or use it must survive, how it is held or worn, safety, and any hardware it needs. Mark each one **must** or **nice to have**. Ask the person only for facts you can't reasonably assume, such as a measurement of the thing it fits. Show the criteria with the results so the person can see what you judged against.

### 2. Gather the evidence

Shortlist about 6 to 10 search results that could plausibly meet the musts, then look closely at the best 3 to 5:

- **Description:** what the designer says it does, stated sizes and clearances, the hardware it needs (blade, magnets, screws), the material they recommend, and any assembly or print orientation notes. A vague description is weak evidence, not a defect.
- **Images and videos:** tell renders from real prints. Look for the part doing its job (holding, cutting, clipping), not just sitting on a table. A short video of it working is strong evidence.
- **Comments and ratings:** what failed, what fit, what people changed, whether it held up over time, and whether the designer replied or released a fix. Note how many comments there are against the number of makes.
- **Files:** is there an editable source (STEP, F3D, SCAD or a customiser)? Are there size variants? Is there a profile or G-code for one of our printers and nozzles? Do the file notes match the description?
- **Remixes:** read the parent model's comments too. A remix usually exists to fix something in the parent. If the parent's complaint is the same one this remix claims to fix, check that this remix's comments confirm the fix.
- **Geometry, when it matters:** import the file into a printer workspace (see above) and check its size and features with the printer service's tools, such as `get_stl_info`, or in the slicer, before you call a fit or wall thickness good.

### 3. Tell design defects from printing errors

Sort every reported problem into one of these. Only design defects count against the model.

- **Recurrent design defect:** the same failure from two or more makers who printed it differently (other printers, materials or settings), tied to the shape: too tight or too loose, breaks at the same spot, a part pops out, a slot holds the hardware at the wrong angle. The designer admitting it, or a remix made to fix it, also counts. A defect is still a defect if a workaround exists. Report the workaround with it.
- **Printing error:** one maker's problem that comes from how it was printed: stringing, elephant's foot, warping, poor bed adhesion, under-extrusion, wrong scale, wet filament, or a layer split from too-cool printing. It is not the model's fault, but note it if it hints at a fragile feature, such as a thin wall that only works with perfect settings.
- **Unclear:** a single complaint with no detail. Keep it as an open risk, not a defect.

Compare complaints with makes. Three fit complaints on a model with 2,000 makes is different from three on a model with 10. A model with many likes but no makes, no real photos and no comments is unproven, not good.

### 4. Assess each shortlisted model

- **Geometry:** does the shape actually do the job? Follow the load through the part. Look for thin walls or pins at stress points, layer lines running across the load (weak) instead of along it, supports needed on surfaces that have to be smooth or accurate, and sharp inside corners where it will crack.
- **Tolerances:** are clearances stated, or are there size variants? Sliding and press fits on FDM usually need clearance designed in. Check the parts that meet real objects (hardware, a roll, a hand) against the measurements in the criteria. For fits and flexing parts, use the printer service's `fdm_fit` and `fdm_flexures` guidance (the `design_guidance` tool where prompts aren't available).
- **Material suitability:** is the recommended material right for the use? PLA creeps under steady load and softens in heat (a hot car, near a heater). PETG is tougher and slightly flexible. ASA or ABS suits outdoor and hot spots. TPU suits grips and parts that must bend. A spring or snap feature designed for PETG may crack in PLA.
- **Ergonomics:** is it comfortable and safe to use as intended? Check grip size, sharp or exposed edges, how much force it takes, one-handed use, and whether it matches the person's hand or setup.
- **Demonstrated function:** has someone shown it working for its real job (photo, video or a clear comment), ideally after real use? A render or "printed fine" is not proof it works.
- **Fits our printers:** check the bed size, nozzle, material and whether an AMS is needed against the printer you'd use. Confirm the current equipment with `list_configured_printers`, `printer_equipment` or `get_print_capabilities`. At the time of writing, the X2D has 0.2, 0.4 and 0.6 hotends with textured and engineering plates, and the A1 has a single 0.4 hotend with a textured plate. A MakerWorld profile made for another printer or nozzle still needs re-slicing for ours.

### 5. Decide

Mark each criterion **met** (with the evidence), **not met** or **unknown**. A model can be recommended only when:

- no must is not met, and no must is hit by a recurrent design defect, and
- the main function is shown by at least one piece of real evidence beyond the designer's own renders (a real photo, a video or a maker confirming it works).

Rank what passes by how well it meets the criteria and how strong the evidence is. Popularity only breaks ties.

**Zero recommendations is a valid answer.** If nothing passes, say so plainly. Show the closest models with what each is missing or what is unknown, and offer next steps: a specific remix that fixes the gap, a test print of just the critical feature, the person accepting a named risk, or designing one with the CAD tools. Never pad the list to reach a number.

## Choosing and reporting

- Recommend up to 3 models that pass, mixed across sites when they are equally good. Fewer is fine, and none is fine. You can list a couple of near misses separately, clearly labelled.
- For each, give the title, site, link and licence, then which criteria it meets and the evidence for each, any known design defects with their workarounds, the printer, nozzle, plate and material you'd use, and popularity (likes, downloads, makes) as context. Say what you could not check.
- State the licence. "Standard Digital File License", "MakerWorld Exclusive" and non-commercial Creative Commons licences limit selling prints or remixing. Point that out when the person mentions selling or sharing.
- Paid or points-locked models are marked `paid`. Don't download those for the person unless they ask.
- Finding and downloading a model never authorizes a print. The house rules in [SKILL.md](../SKILL.md) still apply: prepare and send are separate steps, and the bed must be checked first.

## Worked example: ring-style wrapping paper cutter

The person wants a ring-style cutter for wrapping paper: a ring that sits around the paper roll, with a small captive blade, so paper pulled off the roll is cut by sliding the ring along.

**Acceptance criteria**

1. **Must, blade angle:** the blade is held firmly at a shallow, fixed angle to the paper so it slices cleanly instead of tearing or punching through. The blade can't rock in its slot.
2. **Must, blade safety:** only a small part of the edge is exposed, a finger can't reach it in normal use, and the blade is a standard, named, replaceable one (for example a utility or snap-off blade) that is held captive.
3. **Must, roll retention:** the ring stays on the roll and keeps its position while cutting, fits the person's roll diameters (measure them, or ask), and doesn't scuff or crush the paper on the roll.
4. **Must, paper guidance:** the paper is led flat and square to the blade through a slot or guide, so the cut runs straight, doesn't wander or bunch, and works for both thin and thicker gift paper without snagging.
5. **Nice to have:** comfortable to slide one-handed, size variants or an editable source for other roll sizes, and printable without supports on the blade slot.

**Searches:** "wrapping paper cutter", "gift wrap cutter ring", "wrapping paper roll cutter".

**Evidence to look for**

- A video or real photo of a clean, straight cut. This is the main proof that the blade angle and paper guidance work.
- Comments about tearing, wandering cuts, the blade falling out, or the ring sliding off the roll.
- The blade model named in the description or parts list, and stated roll diameters or size variants.
- Remixes titled things like "thicker rolls" or "better blade holder". These point to a defect in the parent.

**Sorting the complaints**

- "Tears the paper instead of cutting" from several makers is a blade angle or exposure defect. From one maker who used an old blade, it is not.
- "Blade won't seat in the slot" is usually a printing error (elephant's foot or over-extrusion in a tight slot). If several makers on different printers say it, the slot is too tight, which is a tolerance defect.
- "Falls off my roll" is a retention defect if roll sizes aren't stated and several people report it. It is a sizing mismatch if the model clearly says which roll diameter it is for.
- "Cut wanders" or "paper bunches" from several makers is a paper guidance defect.

**Material and printer:** PLA or PETG is fine for a rigid ring. Use PETG for any snap or spring feature that grips the roll, and TPU only if the design calls for a flexible sleeve. It is a small part, so a 0.4 nozzle on either printer works. A 0.2 nozzle on the X2D only helps if the blade slot is very fine.

**Decision:** recommend a model only if all four musts are met and something real shows a clean cut. If no model shows it working, or every candidate has a repeated tearing or slipping complaint, report zero recommendations. Then list the closest models with what is missing, and offer a quick test print of just the blade holder, or designing a cutter around the person's measured roll and chosen blade.

## Site notes

- **Printables:** everything works without a sign-in.
- **MakerWorld:** search, details and comments work without a sign-in. Downloads need the Bambu account sign-in on the web page, which uses an emailed code.
- **Thingiverse:** needs a developer app token, added on the web page. If Thingiverse's Cloudflare check blocks a request, the service reports it as `blocked` and does not try to get around it.
