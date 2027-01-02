"use client";

/**
 * The site's theme lineage viewer for a private lineage. It is reused without
 * changing it (its files are part of the publication gate's code set):
 * - no `slug` / `themeName`, so it builds no public "report an error" link;
 * - a paper without an arXiv id or DOI links to a Semantic Scholar *title
 *   search*; the title can contain the theme, so those lose their link as
 *   soon as they appear and read as plain text;
 * - 「URL をコピー」 is hidden: there is no sharing of a private lineage.
 */
import { Suspense, useLayoutEffect, useRef } from "react";
import type { LineageArtifact } from "../../lib/themes-quality";
import { RelationAuditProvider } from "../lineage/relation-audit";
import { LineageFamilies } from "../themes/LineageFamilies";
import { LineageTree } from "../themes/LineageTree";
import styles from "./account.module.css";

const TITLE_SEARCH = 'a[href*="semanticscholar.org/search"]';

export function PrivateViewer({ artifact }: { artifact: LineageArtifact }) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const strip = () => {
      for (const a of node.querySelectorAll(TITLE_SEARCH)) {
        for (const name of ["href", "target", "rel"]) a.removeAttribute(name);
      }
    };
    strip();
    const observer = new MutationObserver(strip);
    observer.observe(node, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["href"],
    });
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={root} className={styles.viewer} data-private-viewer>
      <Suspense fallback={null}>
        <RelationAuditProvider value={false}>
          <LineageFamilies artifact={artifact}>
            {(shown, familyKey, notices) => (
              <LineageTree key={familyKey} artifact={shown} notices={notices} />
            )}
          </LineageFamilies>
        </RelationAuditProvider>
      </Suspense>
    </div>
  );
}
