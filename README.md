# HKUST-Timetable-Planner-Addon

Browser extension for the [HKUST Timetable Planner](https://admlu65.ust.hk/) that lets you plan any term HKUST has published, not only the ones the planner has opened.

Chrome Web Store: https://chrome.google.com/webstore/detail/hkust-timetable-addon/amgobcacdjcliphhejphfhcdhaikhcme

## How it works

Since early 2026 the planner server answers **"Invalid term selected."** for every term it has not opened, so re-enabling greyed-out terms in the dropdown (what versions up to 0.5 did) no longer works.

From 0.6 the extension fills in for the server on those terms:

- **Courses and sections** come from the public [Class Schedule & Quota](https://w5.ab.ust.hk/wcq/cgi-bin/) pages. They are converted to the planner's own format, using the same rules the planner server applies (checked course by course against its data).
- **Timetables** for those terms are kept in the extension's storage in your browser. Once HKUST opens the term in the planner, they still show up there, listed before the planner's own timetables.
- Terms served this way have an orange dot in the term dropdown, and a notice appears while one is selected.

Terms the planner already supports are left entirely to the planner.

**Not available** for terms served by the extension: Suggest Timetables, upload to the SIS shopping cart, calendar/image export, Common Core and Favourites lists, and requirement checks. These need the planner server.

## Install from source

```bash
python3 scripts/build.py
```

This writes `dist/chrome`, `dist/firefox` and `dist/safari` (load these unpacked) plus a `.zip` of each for store uploads.

- **Chrome / Edge / Brave / Arc / Comet**: open `chrome://extensions`, turn on Developer mode, click *Load unpacked* and pick `dist/chrome`.
- **Firefox** (128+): open `about:debugging#/runtime/this-firefox`, click *Load Temporary Add-on* and pick `dist/firefox/manifest.json`. For a permanent install, the zip has to be signed through addons.mozilla.org (listed or unlisted).
- **Safari** (macOS): needs Xcode.
  ```bash
  xcrun safari-web-extension-converter dist/safari --app-name "HKUST Timetable Addon" --bundle-identifier com.example.hkust-timetable-addon --macos-only
  ```
  Build and run the generated project in Xcode. In Safari, turn on *Settings → Advanced → Show features for web developers*, then *Develop → Allow Unsigned Extensions*, and enable the extension in *Settings → Extensions*. Allow it on admlu65.ust.hk and w5.ab.ust.hk when asked. To publish in the App Store, you need an Apple Developer Program membership.

## Files

| File | Runs in | Does |
| --- | --- | --- |
| `content-script.js` | planner page (isolated) | Term dropdown, timetable storage, talks to the page hook |
| `page-hook.js` | planner page (main world) | jQuery transport that answers the planner's requests for unopened terms |
| `wcq-parser.js` | planner page (isolated) | Parses Class Schedule & Quota HTML |
| `background.js` | background | Fetches Class Schedule & Quota pages (the site sends no CORS headers) |

License: MIT
