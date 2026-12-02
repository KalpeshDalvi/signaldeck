export function projectInvestigationHref(scope: string, id: string, postmortem = false) {
  return `/investigations/${encodeURIComponent(id)}${postmortem ? "/postmortem" : ""}?workspace=${encodeURIComponent(scope)}`;
}
