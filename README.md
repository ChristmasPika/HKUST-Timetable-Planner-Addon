# HKUST Timetable Addon+

Unofficial browser extension for the [HKUST Timetable Planner](https://admlu65.ust.hk/) that lets you plan any term HKUST has published, not only the ones the planner has opened, and shows each instructor's UST Rankings grade. Not affiliated with or endorsed by HKUST or UST Rankings.

Based on [HKUST Timetable Addon](https://chrome.google.com/webstore/detail/hkust-timetable-addon/amgobcacdjcliphhejphfhcdhaikhcme) by Arcaneless. Download the latest version from [Releases](https://github.com/ChristmasPika/HKUST-Timetable-Planner-Addon/releases).

## How it works

Since early 2026 the planner server answers **"Invalid term selected."** for every term it has not opened, so re-enabling greyed-out terms in the dropdown (what versions up to 0.5 did) no longer works.

From 0.6 the extension fills in for the server on those terms:

- **Courses and sections** come from the public [Class Schedule & Quota](https://w5.ab.ust.hk/wcq/cgi-bin/) pages. They are converted to the planner's own format, using the same rules the planner server applies (checked course by course against its data).
- **Timetables** for those terms are kept in the extension's storage in your browser. Once HKUST opens the term in the planner, they still show up there, listed before the planner's own timetables.
- **Favourites and My Plan** work there too: the heart and lightbulb in the course box save to the extension's storage. My Plan is kept per term; Favourites are shared by all such terms and are separate from the planner's own.
- Terms served this way have an orange dot in the term dropdown, and a notice appears while one is selected.

Terms the planner already supports are left entirely to the planner.

**Not available** for terms served by the extension: Suggest Timetables, upload to the SIS shopping cart, calendar/image export, and requirement checks. These need the planner server.

## Common Core by admission year

The planner's own **Common Core Courses** list only has the areas of the curriculum for students admitted before 2022. The extension replaces it, for every term, with the areas Class Schedule & Quota lists for each group of students. Opening it first lists the groups, and each group lists its areas:

- Admitted from 2026 (adds Human-AI Co-Creation and Data Literacy, HAIC, in place of CTDL)
- Admitted in 2025 (adds Sustainability, SUS)
- Admitted in 2022-2024
- Admitted before 2022 (36-credit program)

Areas are named as before, e.g. **Common Core (E-Comm)** or **Common Core (SUS)**, and clicking one lists its courses for the selected term. The course lists come from Class Schedule & Quota for that term, because a course counts towards an area only in a term it is listed there.

The small tag beside each course in a list (subjects, search, Favourites, My Plan) also follows the new areas: it shows the course's areas for the group you last opened under Common Core Courses (the newest group until you open one), e.g. **A/H** or **SA/SUS**, and no tag if the course is not Common Core for that group in that term.

## Matching lecture and tutorial sections

For courses that require the tutorial or lab to match the lecture (Class Schedule & Quota marks them "Matching between Lecture & Tutorial required"), choosing a lecture greys out the other tutorials or labs, so L08 can only be taken with T08A, T08B, LA08 and so on.

## Instructor grades

When you open a course's section picker, each section lists its instructors with their letter grade from [UST Rankings](https://ust-rankings.com/rankings/instructors) (A+ to F), or **N/A** if they are not on UST Rankings. Rated instructors are listed first; the hover tooltip shows the grade next to every name.

The grade matches the one UST Rankings shows with its default "learning" setting for the same term (or its latest term, if it has no data for the selected one yet). The extension downloads UST Rankings' public data files (about 4 MB, refreshed at most every 6 hours) and computes the grades in the background as soon as the planner opens, so they are usually ready by the time you click a course. After that, grades show instantly from the copy kept in your browser and are brought up to date in the background. Nothing about you is sent anywhere.

Grades are computed from data that UST Rankings publishes; the data and the ratings belong to UST Rankings and its contributors. The extension downloads them into your browser when it runs and does not copy them into this repository or its releases.

Parquet decoding uses [hyparquet](https://github.com/hyparam/hyparquet) 1.34.0 and [fzstd](https://github.com/101arrowz/fzstd) 0.1.1 (both MIT). Their browser source files are included unmodified under `vendor/`, with their licences (hyparquet's Node-only `node.js` and `types.d.ts` are left out, and fzstd's `esm/index.mjs` is saved as `index.js`, because some browsers will not load `.mjs` files from an extension).

## Install from source

```bash
python3 scripts/build.py
```

This writes `dist/chrome`, `dist/firefox` and `dist/safari` (load these unpacked) plus a `.zip` of each for store uploads.

- **Chrome / Edge / Brave / Arc / Comet**: open `chrome://extensions`, turn on Developer mode, click *Load unpacked* and pick `dist/chrome`.
- **Firefox** (128+): open `about:debugging#/runtime/this-firefox`, click *Load Temporary Add-on* and pick `dist/firefox/manifest.json`. For a permanent install, the zip has to be signed through addons.mozilla.org (listed or unlisted).
- **Safari** (macOS): needs Xcode.
  ```bash
  xcrun safari-web-extension-converter dist/safari --app-name "HKUST Timetable Addon+" --bundle-identifier com.example.hkust-timetable-addon-plus --macos-only
  ```
  Build and run the generated project in Xcode. In Safari, turn on *Settings → Advanced → Show features for web developers*, then *Develop → Allow Unsigned Extensions*, and enable the extension in *Settings → Extensions*. Allow it on admlu65.ust.hk and w5.ab.ust.hk when asked. To publish in the App Store, you need an Apple Developer Program membership.

## Files

| File | Runs in | Does |
| --- | --- | --- |
| `content-script.js` | planner page (isolated) | Term dropdown, timetable storage, talks to the page hook |
| `page-hook.js` | planner page (main world) | jQuery transport that answers the planner's requests for unopened terms |
| `wcq-parser.js` | planner page (isolated) | Parses Class Schedule & Quota HTML |
| `background.js` | background (ES module) | Fetches Class Schedule & Quota pages (the site sends no CORS headers) and answers grade lookups |
| `ratings.js` | background | Downloads UST Rankings data and computes instructor letter grades |
| `vendor/` | background | hyparquet and fzstd, unmodified |

## Credits and licence

- Original extension: [HKUST Timetable Addon](https://github.com/Arcaneless/HKUST-Timetable-Planner-Addon) by Arcaneless (MIT).
- Course data: HKUST's public [Class Schedule & Quota](https://w5.ab.ust.hk/wcq/cgi-bin/), read live in your browser.
- Instructor grades: [UST Rankings](https://ust-rankings.com).
- Icon: the HKUST Timetable Planner's own icon, as in the original extension.

HKUST and UST Rankings names are used only to say what this extension works with.

Privacy: the extension collects no data; see [PRIVACY.md](PRIVACY.md).

Licence: MIT, see [LICENSE](LICENSE).
