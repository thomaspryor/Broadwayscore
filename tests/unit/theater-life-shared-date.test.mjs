// LIVE-DATA-LANE: asserts on committed data/pending-fixes/bro-9109*.json plans
// BRO-9109: Theater Life stored the day it bulk-uploaded old print reviews as
// their publishDate (2007-01-18 and five later batches). The landed fix plans
// must give every one of them the show's opening date, marked provisional.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const EXPECTED = {
  "13-2008/theater-life--eric-march.json": "2008-10-05",
  "a-chorus-line-2006/theater-life--eric-march.json": "2006-10-05",
  "a-little-night-music-2009/theater-life--eric-march.json": "2009-12-13",
  "all-about-me-2010/theater-life--eric-march.json": "2010-03-18",
  "august-osage-county-2007/theater-life--eric-march.json": "2007-12-04",
  "book-of-mormon-2011/theater-life--eric-march.json": "2011-03-24",
  "bring-it-on-the-musical-2012/theater-life--eric-march.json": "2012-08-01",
  "god-of-carnage-2009/theater-life--eric-march.json": "2009-03-22",
  "grey-gardens-2006/theater-life--eric-march.json": "2006-11-02",
  "heartbreak-house-2006/theater-life--eric-march.json": "2006-10-11",
  "heartbreak-house-2006/theater-life--unknown.json": "2006-10-11",
  "in-the-heights-2008/theater-life--eric-march.json": "2008-03-09",
  "jersey-boys-2005/theater-life--eric-march.json": "2005-11-18",
  "les-miserables-2006/theater-life--eric-march.json": "2006-11-09",
  "losing-louie-2006/theater-life--eric-march.json": "2006-10-12",
  "martin-short-fame-becomes-me-2006/theater-life--eric-march.json": "2006-08-17",
  "mary-poppins-2006/theater-life--eric-march.json": "2006-11-16",
  "mary-stuart-2009/theater-life--eric-march.json": "2009-04-19",
  "newsies-the-musical-2012/theater-life--eric-march.json": "2012-03-29",
  "once-2012/theater-life--eric-march.json": "2012-03-18",
  "south-pacific-2008/theater-life--eric-march.json": "2008-04-03",
  "tarzan-2006/theater-life--eric-march.json": "2006-05-10",
  "the-color-purple-2005/theater-life--eric-march.json": "2005-12-01",
  "the-drowsy-chaperone-2006/theater-life--eric-march.json": "2006-05-01",
  "the-little-dog-laughed-2006/theater-life--eric-march.json": "2006-11-13",
  "the-little-mermaid-2008/theater-life--eric-march.json": "2008-01-10",
  "the-vertical-hour-2006/theater-life--eric-march.json": "2006-11-30",
  "west-side-story-2009/theater-life--eric-march.json": "2009-03-19",
};

const actions = ["", "-b", "-c"].flatMap(s =>
  JSON.parse(readFileSync(new URL(`../../data/pending-fixes/bro-9109${s}.json`, import.meta.url))).plan.actions);
const newValue = (file, field) => actions.find(a => a.file === file && a.field === field)?.newValue;

test("every bulk-upload date is replaced with the opening date", () => {
  for (const [file, opening] of Object.entries(EXPECTED)) {
    assert.equal(newValue(file, "publishDate"), opening, file);
    const source = file.startsWith("jersey-boys") ? "printed-in-text" : "aggregator-listing:theater-life-upload";
    assert.equal(newValue(file, "dateSource"), source, file);
  }
});

test("flags the upload date caused are cleared", () => {
  for (const file of [
    "13-2008/theater-life--eric-march.json",
    "heartbreak-house-2006/theater-life--unknown.json",
    "losing-louie-2006/theater-life--eric-march.json",
    "martin-short-fame-becomes-me-2006/theater-life--eric-march.json",
    "mary-stuart-2009/theater-life--eric-march.json",
  ]) {
    assert.equal(newValue(file, "wrongProduction"), false, file);
    assert.equal(newValue(file, "wrongProductionManualClear"), true, file);
  }
  assert.equal(newValue("all-about-me-2010/theater-life--eric-march.json", "rejectionReason"), null);
});
