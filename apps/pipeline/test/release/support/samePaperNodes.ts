/**
 * #1081: rewrite two non-focus nodes of a parsed theme lineage into the ICCV
 * and the arXiv record of "Fast R-CNN" (values from OpenAlex). With
 * `sameAuthor: false` the second one is another author's paper of that title.
 */
export function plantFastRcnnPair(
  lineage: { nodes: Record<string, unknown>[] },
  options: { sameAuthor: boolean },
): [string, string] {
  const [a, b] = lineage.nodes.filter((n) => n.is_focus !== true);
  if (a === undefined || b === undefined) throw new Error("the theme has no two non-focus nodes");
  const common = { title: "Fast R-CNN", year: 2015 };
  Object.assign(a, common, {
    authors: ["Ross B. Girshick"],
    doi: "10.1109/iccv.2015.169",
    aliases: [["doi", "10.1109/iccv.2015.169"]],
  });
  delete a.arxiv_id;
  Object.assign(b, common, {
    authors: [options.sameAuthor ? "Ross B. Girshick" : "Michael Baron"],
    arxiv_id: "1504.08083",
    doi: "10.48550/arxiv.1504.08083",
    aliases: [
      ["arxiv", "1504.08083"],
      ["doi", "10.48550/arxiv.1504.08083"],
    ],
  });
  return [String(a.id), String(b.id)];
}
