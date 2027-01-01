---
"triangle": patch
---

Every row in a garden's lists opens: plants, measurements and constraints now have a page of their own (`/plants/:id`, `/constraints/:id`), and so do the measurements and plants listed on a point. On the map, a canopy opens its plant and a feature opens its editor. A tape pull's distance can be corrected where it is shown, through the new `garden/update-measurement` (`PUT /measurements/:id/distance`, `garden:manage`): the pull keeps its id and history, and a changed distance drops the verified mark. "Edit JSON" uses it for a changed distance too.
