import { useState } from "react";
import { treeSizePage } from "./tree-sizes-tools.mjs";

const pageSizes = [25, 50, 100];

export function useTreeSizePage<Row>(entries: Row[]) {
  const [pageSize, setPageSize] = useState(pageSizes[0]);
  const [page, setPage] = useState(0);
  const { currentPage, totalPages, rows } = treeSizePage(entries, page, pageSize);
  return {
    rows,
    controls: { pageSize, currentPage, totalPages, rowCount: entries.length, setPage, setPageSize },
  };
}

export function TreeSizePager({
  label, pageSize, currentPage, totalPages, rowCount, setPage, setPageSize,
}: {
  label: string;
  pageSize: number;
  currentPage: number;
  totalPages: number;
  rowCount: number;
  setPage: (page: number) => void;
  setPageSize: (size: number) => void;
}) {
  return (
    <>
      <label>
        1ページ
        <select
          aria-label={`${label}のページ件数`}
          value={pageSize}
          onChange={(event) => {
            setPageSize(Number(event.target.value));
            setPage(0);
          }}
        >
          {pageSizes.map((size) => <option key={size} value={size}>{size}</option>)}
        </select>
      </label>
      <button type="button" aria-label={`${label}の前のページ`} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
        前のページ
      </button>
      <span role="status">{currentPage + 1} / {totalPages}ページ · {rowCount}件</span>
      <button type="button" aria-label={`${label}の次のページ`} disabled={currentPage === totalPages - 1} onClick={() => setPage(currentPage + 1)}>
        次のページ
      </button>
    </>
  );
}
