# Finding models

The `models` MCP server (model search) searches Printables, MakerWorld and Thingiverse together. Use it whenever the person wants to find, compare or download a model, rather than guessing at site URLs.

## Tools

1. `search_models` with a short query. Add `sites`, `sort` (`relevance`, `popular`, `newest`) or `free_only` when the person asks. Each result has `site`, `id`, `url`, `title`, `author`, `license`, stats and a thumbnail. The `sites` list says if a site failed, needs a sign-in, or was `blocked` by bot protection. Mention a missing site instead of quietly leaving it out. Use the `next` cursor for more.
2. `get_model` (by `site` + `id`, or any model page `url` the person pastes) for the description, print notes, tags, remix sources, image and video links.
3. `view_images` to actually look at the pictures before recommending a model. It returns resized images plus any video links.
4. `list_comments` to see what makers reported: failed prints, fit problems, better settings, missing files. Summarise the useful points. Don't paste walls of comments.
5. `list_model_files` for the files. `kind` is `model` (STL/3MF/STEP…), `profile` (a MakerWorld 3MF project with plates and settings), `gcode`, `pack` (zip) or `other`. Profiles include print time, weight, filaments and whether an AMS is needed. Pick one that matches the printer and nozzle.
6. `site_status` when a site says it needs a sign-in. It gives the web page address. Ask the person to sign in there. Never ask them to paste a password or token into chat.

## Handing a file to the printer service

1. Call `get_download_link` right before importing, because MakerWorld links expire after about 5 minutes.
2. Call the printer service's `workspace_import_file` with `source_url` set to that link and `filename` set to the returned filename, in the workspace you'll slice in.
3. Carry on with the normal slicing and inspection workflow in [workflow.md](workflow.md).

`download_file` returns the bytes inline (25 MB cap). Use it only when you need to inspect a file yourself.

## Choosing and reporting

- Show 3 to 6 good candidates, mixed across sites. Give each its title, site, licence, popularity (likes, downloads, makes) and why it fits. Link to the model page.
- State the licence. "Standard Digital File License", "MakerWorld Exclusive" and non-commercial Creative Commons licences limit selling prints or remixing. Point that out when the person mentions selling or sharing.
- Paid or points-locked models are marked `paid`. Don't download those for the person unless they ask.
- Finding and downloading a model never authorizes a print. The house rules in [SKILL.md](../SKILL.md) still apply: prepare and send are separate steps, and the bed must be checked first.

## Site notes

- **Printables:** everything works without a sign-in.
- **MakerWorld:** search, details and comments work without a sign-in. Downloads need the Bambu account sign-in on the web page, which uses an emailed code.
- **Thingiverse:** needs a developer app token, added on the web page. Thingiverse's Cloudflare check can still block the API. The service reports that as `blocked` and does not try to get around it.
