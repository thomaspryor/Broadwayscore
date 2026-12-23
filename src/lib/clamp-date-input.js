'use strict';

/**
 * Hold a native date input's value inside its min/max (BRO-9793). iPhone Safari
 * shows and returns any date whatever min/max say, so the limit must be applied
 * to the value too: a "Date seen" in the future was saved as picked.
 * Values and bounds are the input's own strings (YYYY-MM-DD or HH:MM), which
 * sort as text. An empty value (cleared) and missing bounds pass through.
 * @param {string} value
 * @param {string | undefined} min
 * @param {string | undefined} max
 * @returns {string}
 */
function clampDateInput(value, min, max) {
  if (!value) return value;
  if (min && value < min) return min;
  if (max && value > max) return max;
  return value;
}

module.exports = { clampDateInput };
