import { setTimeout as sleep } from "node:timers/promises";

// A failed response does not imply the write failed. Look for this run's exact body first.
export async function postWithRecovery({ event, body, headSha, bot, list, checkSnapshot, prior, post, wait = sleep }) {
  const state = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[event];
  for (let attempt = 0; ; attempt++) {
    try {
      const review = post();
      if (!review?.node_id) throw Error("Empty review response");
      return review;
    } catch (error) {
      if (
        !/HTTP 5\d\d|unexpected end of JSON input|empty review response|timed? ?out|connection reset/i.test(
          error.message
        )
      )
        throw error;
      await wait(1000 * (attempt + 1));
      const reviews = list();
      const landed = reviews.find(
        (r) =>
          r.author === bot &&
          // PUT changes the body, not the commit the original review was submitted against.
          (prior ? r.id === prior.id : r.commit_id === headSha) &&
          r.state === state &&
          r.body.trim() === body.trim()
      );
      if (landed) return landed;
      if (attempt >= 2) throw error;
      checkSnapshot(reviews);
      if (
        prior &&
        !reviews.some((r) => r.id === prior.id && r.author === bot && r.state === state && r.body === prior.body)
      )
        throw Error("Review changed before update retry; rerun.");
    }
  }
}
