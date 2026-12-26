/**
 * Report a failed add and always release the search result's loading state.
 * Return false so the search stays open and the user can retry.
 * @param {() => Promise<void>} add
 * @param {() => void} reportError
 * @param {() => void} clearLoading
 * @returns {Promise<boolean>}
 */
async function addShowWithFeedback(add, reportError, clearLoading) {
  try {
    await add();
    return true;
  } catch {
    reportError();
    return false;
  } finally {
    clearLoading();
  }
}

module.exports = { addShowWithFeedback };
