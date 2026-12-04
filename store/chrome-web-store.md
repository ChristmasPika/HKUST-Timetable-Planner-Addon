# Chrome Web Store listing

Copy each field into the Developer Dashboard. Images are in this folder.

## Package

Upload `HKUST-Timetable-Addon-Plus-<version>-chrome.zip` from the latest release, or `dist/chrome.zip` after `python3 scripts/build.py`.

## Store listing tab

**Summary** (from the manifest, 127 of 132 characters):

> Unofficial add-on for the HKUST Timetable Planner: plan unopened terms, Common Core by admission year, and UST Rankings grades.

**Description** (plain text, paste as is):

```
HKUST Timetable Addon+ adds features to the HKUST Timetable Planner (admlu65.ust.hk).

PLAN TERMS THE PLANNER HASN'T OPENED
The official planner only lets you plan terms it has opened, and answers "Invalid term selected." for the rest. This extension fills the gap for every term HKUST has published on Class Schedule & Quota: pick the term as usual and browse subjects, search courses, pick sections and build timetables. Timetables for these terms are saved in your browser and show up in the planner once HKUST opens the term. These terms have an orange dot in the term menu.

COMMON CORE BY ADMISSION YEAR
The planner's Common Core list only has the old pre-2022 areas. The extension replaces it with the current areas for each group of students (admitted from 2026, in 2025, in 2022-2024, and before 2022), such as Common Core (SUS) or Common Core (HAIC), with the courses offered in the selected term. The small tag next to each course follows the group you chose, e.g. A/H or SA/SUS.

MATCHING LECTURES AND TUTORIALS
For courses that require the tutorial or lab to match the lecture, picking a lecture greys out the tutorials and labs that don't match, so L08 can only go with T08A, LA08 and so on.

INSTRUCTOR GRADES
The section picker shows each instructor's letter grade from UST Rankings (A+ to F, or N/A), the same grade UST Rankings shows with its default settings. Grades load in the background when the planner opens.

PRIVACY
No account, no tracking, no data collected. Everything the extension saves stays in your browser. It only reads public pages from HKUST's Class Schedule & Quota and public data files from UST Rankings.

Unofficial. Not affiliated with or endorsed by HKUST or UST Rankings. Based on HKUST Timetable Addon by Arcaneless. Open source (MIT): https://github.com/ChristmasPika/HKUST-Timetable-Planner-Addon
```

**Category:** Education

**Language:** English

**Store icon:** 128×128, the same `icon128.png` as in the package.

**Screenshots** (1280×800):

1. `screenshot-1-grades.png`: instructor grades in the section picker
2. `screenshot-2-common-core.png`: Common Core by admission year
3. `screenshot-3-unopened-term.png`: planning a term the planner hasn't opened

These were captured at 800×500 and scaled up, so they are slightly soft. For sharper ones, retake them in Chrome with the extension installed: open DevTools, turn on the device toolbar, set it to 1280×800, set up the screen, then use the device toolbar's ⋮ menu → *Capture screenshot*. Avoid showing low grades next to instructors' names; the course here (ECON 2103, Spring 2025-26) has only B and above.

**Small promo tile** (440×280): `promo-small-440x280.png`

**Official URL:** none (leave empty)

**Homepage URL:** https://github.com/ChristmasPika/HKUST-Timetable-Planner-Addon

**Support URL:** https://github.com/ChristmasPika/HKUST-Timetable-Planner-Addon/issues

## Privacy practices tab

**Single purpose description:**

```
Adds features to the HKUST Timetable Planner (admlu65.ust.hk): planning terms the planner has not opened yet, Common Core lists by admission year, matching lecture and tutorial sections, and instructor grades from UST Rankings.
```

**Permission justifications:**

`storage`
```
Saves the timetables users make for terms the official planner has not opened yet, and caches public course data and instructor grades so the planner stays fast. Everything stays on the user's device.
```

Host permission `https://w5.ab.ust.hk/wcq/*`
```
Reads HKUST's public Class Schedule & Quota pages for course, section and Common Core information. The site sends no CORS headers, so the background script fetches the pages (without cookies) for the content script.
```

Content script on `https://admlu65.ust.hk/*` (if asked)
```
The extension's features appear inside the HKUST Timetable Planner page, so it runs only on that site.
```

**Are you using remote code?** No, I am not using remote code.

```
All JavaScript is included in the package. The extension only downloads data: HTML pages from Class Schedule & Quota and Parquet data files from UST Rankings, which are parsed, never executed.
```

**Data usage:** tick none of the data types (the extension collects no user data). Then tick all three certifications:

- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL:** https://github.com/ChristmasPika/HKUST-Timetable-Planner-Addon/blob/master/PRIVACY.md

## Distribution tab

- **Payments:** Free
- **Visibility:** Public (or Unlisted for a soft launch: only people with the link can install it)
- **Regions:** All regions

## Test instructions (if the reviewer asks)

```
The extension works on https://admlu65.ust.hk/, which needs an HKUST login, so the reviewer may not be able to sign in. The public data it reads can be checked without logging in at https://w5.ab.ust.hk/wcq/cgi-bin/ (Class Schedule & Quota) and https://ust-rankings.com (UST Rankings). Screenshots show each feature.
```
