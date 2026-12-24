// The idle film: when it may start, and that the file it names is in the repository.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { ALL_SCREENS } from "../src/components/kiosk/state.ts";
import { FILM_START_MS, IDLE_FILM, filmDue } from "../src/components/kiosk/idleFilm.ts";

const prices = { bwPaise: IDLE_FILM.bwPaise, colorPaise: IDLE_FILM.colorPaise };

test("the film starts only on a start screen nobody has touched for the whole wait", () => {
  assert.equal(filmDue("welcome", FILM_START_MS - 1, prices), false);
  assert.equal(filmDue("welcome", FILM_START_MS, prices), true);
  for (const screen of ALL_SCREENS.filter((s) => s !== "welcome")) assert.equal(filmDue(screen, FILM_START_MS * 10, prices), false, screen);
});

test("the film never plays with prices other than the ones charged", () => {
  assert.equal(filmDue("welcome", FILM_START_MS, null), false, "prices unknown");
  assert.equal(filmDue("welcome", FILM_START_MS, { ...prices, bwPaise: 300 }), false);
  assert.equal(filmDue("welcome", FILM_START_MS, { ...prices, colorPaise: 1000 }), false);
});

test("the film file exists", () => {
  assert.ok(existsSync(new URL(`../public${IDLE_FILM.src}`, import.meta.url)));
});
