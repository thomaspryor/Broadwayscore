'use strict';

/**
 * Hold a native date input's value inside its min/max (BRO-9793). iPhone Safari
 * shows and returns any date whatever min/max say, so the limit must be applied
 * to the value too: a "Date seen" in the future was saved as picked.
 * Values and bounds are the input's own strings (YYYY-MM-DD or HH:MM), which
 * sort as text at equal length; a longer one is a year past 9999, so it is later.
 * An empty value (cleared) and missing bounds pass through.
 * @param {string} value
 * @param {string | undefined} min
 * @param {string | undefined} max
 * @returns {string}
 */
function clampDateInput(value, min, max) {
  if (!value) return value;
  if (min && isBefore(value, min)) return min;
  if (max && isBefore(max, value)) return max;
  return value;
}

function isBefore(a, b) {
  return a.length === b.length ? a < b : a.length < b.length;
}

/**
 * What to do when a touch wheel closes. `picked` counts as a pick whenever it
 * differs from the saved value, even if the limit brings it back to that value:
 * callers record that the person chose a date (RatingEditor's dateTouched), so
 * a late suggestion does not replace it.
 * @param {string} picked
 * @param {string} saved
 * @param {string | undefined} min
 * @param {string | undefined} max
 * @returns {{ value: string, commit: boolean }}
 */
function settleDatePick(picked, saved, min, max) {
  return { value: clampDateInput(picked, min, max), commit: picked !== saved };
}

module.exports = { clampDateInput, settleDatePick };
