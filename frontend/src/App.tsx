import { Combobox } from "@base-ui/react/combobox";
import { Popover } from "@base-ui/react/popover";
import {
  Badge,
  Brand,
  Button,
  Dropdown,
  Header,
  Heading,
  Input,
  Modal,
  Navbar,
  Separator,
  Sidebar,
  Spacer,
  Text,
  Textarea,
} from "@fluxui-dev/react";
import {
  ArrowDownTrayIcon,
  Bars2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleStackIcon,
  FolderIcon,
  HeartIcon,
  HomeIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
  TagIcon,
  TrashIcon,
  XMarkIcon,
} from "@fluxui-dev/react/icons";
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { CardThumbnail, type CardPreviewPreference, type ThumbnailStatus } from "./CardThumbnail";
import { previewByteLimit } from "./previewLimits";
import { StoragePage } from "./StoragePage";
import {
  UploadFilePicker,
  selectedFolderName,
  uploadBody,
  type QueuedFile,
} from "./UploadFilePicker";

const Viewer = lazy(() => import("./Viewer"));
const maxModelFiles = 32;
const maxTags = 20;
const maxModelSelection = 8;

type ModelFile = { id: number; name: string; size: number; folder: string | null };
type Category = { id: number; name: string };
type ModelMetadata = {
  id: string;
  title: string;
  notes: string;
  revision: number;
  tags: string[];
  category: Category | null;
};
type Model = ModelMetadata & {
  favorite: boolean;
  cover_file_id: number | null;
  files: ModelFile[];
};
type MetadataChange = Partial<Pick<ModelMetadata, "title" | "notes" | "tags">> & {
  category_id?: number | null;
};
type ModelSummary = {
  id: string;
  title: string;
  favorite: boolean;
  file_count: number;
  preview_file: ModelFile | null;
  preview_image_id: number | null;
  thumbnail_id: number | null;
  thumbnail_status: ThumbnailStatus;
  tags: string[];
  category: Category | null;
};
type ModelPage = { models: ModelSummary[]; has_more: boolean };
type Tag = { id: number; tag: string; model_count: number };
type TagPage = { tags: Tag[]; has_more: boolean };
type TagReference = Pick<Tag, "id" | "tag">;
type TagMergeImpact = { model_count: number };
type CategoryPage = { categories: (Category & { model_count: number })[]; has_more: boolean };

const sortOptions = {
  newest: "Newest first",
  oldest: "Oldest first",
  "name-asc": "Name (A–Z)",
  "name-desc": "Name (Z–A)",
};

const cardPreviewStorageKey = "makerbucket.cardPreview";
const cardPreviewOptions = {
  photos: "Photos first",
  renders: "3D renders first",
} satisfies Record<CardPreviewPreference, string>;

function readCardPreviewPreference(): CardPreviewPreference {
  try {
    if (window.localStorage.getItem(cardPreviewStorageKey) === "renders") return "renders";
  } catch {
    // Storage may be blocked by the browser.
  }
  return "photos";
}

function currentPage(params: URLSearchParams) {
  const page = Number(params.get("page") ?? "0");
  return Number.isSafeInteger(page) && page > 0 && page <= 0xffffffff ? page : 0;
}

function libraryParams({
  search = "",
  tags = [] as string[],
  category = "",
  sort = "newest",
  favorites = false,
  page = 0,
} = {}) {
  const params = new URLSearchParams();
  if (search) params.set("q", search);
  for (const tag of tags) params.append("tag", tag);
  if (category) params.set("category", category);
  if (sort !== "newest") params.set("sort", sort);
  if (favorites) params.set("favorites", "true");
  if (page) params.set("page", String(page));
  return params;
}

function libraryUrl(options?: Parameters<typeof libraryParams>[0]) {
  const params = libraryParams(options);
  return params.size ? `/?${params}` : "/";
}

function Pagination({
  page,
  hasMore,
  pageUrl,
}: {
  page: number;
  hasMore: boolean;
  pageUrl: (page: number) => string;
}) {
  if (page === 0 && !hasMore) return null;
  return (
    <nav className="pagination" aria-label="Result pages">
      {page > 0 && (
        <a className="text-link" href={pageUrl(page - 1)}>
          Previous
        </a>
      )}
      <span>Page {page + 1}</span>
      {hasMore && (
        <a className="text-link" href={pageUrl(page + 1)}>
          Next
        </a>
      )}
    </nav>
  );
}

async function checkedRequest(url: string, options?: RequestInit) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error((await response.text()) || `Request failed (${response.status}).`);
  }
  return response;
}

function updateFavorite(id: string, favorite: boolean) {
  return checkedRequest(`/api/models/${id}/favorite`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ favorite }),
  });
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  return (await checkedRequest(url, options)).json();
}

function useResource<T>(url: string | null, version = 0) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    request<T>(url, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          setError("");
          setData(value);
        }
      })
      .catch((failure: Error) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [url, version]);

  return { data, error, setData };
}

function Upload() {
  const [files, setFiles] = useState<QueuedFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [readingFolder, setReadingFolder] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (uploading || readingFolder || !files.length) return;
    setError("");
    setUploading(true);
    try {
      const model = await request<Model>("/api/models", {
        method: "POST",
        body: uploadBody(event.currentTarget, files),
      });
      window.location.assign(`/models/${model.id}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Upload failed.");
      setUploading(false);
    }
  }

  return (
    <aside className="panel upload-panel">
      <h2>Add a model</h2>
      <p>
        Group STL, 3MF, STEP, and SolidCraft (.sc) files with pictures and notes in a single model.
      </p>
      <form onSubmit={submit}>
        <label htmlFor="title">
          Model name <span>(optional)</span>
        </label>
        <Input
          id="title"
          name="title"
          placeholder={selectedFolderName(files) ?? "Defaults to the first 3D filename"}
          maxLength={160}
        />
        <UploadFilePicker
          allowFolder
          disabled={uploading || readingFolder}
          files={files}
          maxFiles={maxModelFiles}
          help={`Include at least one 3D file. Attach PNG, JPEG, WebP, GIF, TXT, or Markdown files. Up to ${maxModelFiles} files.`}
          onChange={(next) => {
            setFiles(next);
            setError("");
          }}
          onError={setError}
          onReadingFolderChange={setReadingFolder}
        />
        {readingFolder && <p role="status">Reading folder…</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <Button
          type="submit"
          variant="primary"
          disabled={uploading || readingFolder || !files.length}
        >
          {uploading ? "Uploading…" : "Upload model"}
        </Button>
      </form>
    </aside>
  );
}

function readLibraryFilters(params: URLSearchParams) {
  const search = params.get("q") ?? "";
  const tags = [...new Set(params.getAll("tag").map((tag) => tag.trim().toLowerCase()))].filter(
    Boolean,
  );
  const categoryParam = params.get("category") ?? "";
  const category =
    /^\d+$/.test(categoryParam) && Number.isSafeInteger(Number(categoryParam))
      ? String(Number(categoryParam))
      : "";
  const sortParam = params.get("sort") ?? "";
  const sort = Object.hasOwn(sortOptions, sortParam)
    ? (sortParam as keyof typeof sortOptions)
    : "newest";
  const favorites = params.get("favorites") === "true";
  return { search, tags, category, sort, favorites };
}

type LibraryFilters = ReturnType<typeof readLibraryFilters>;

function HeaderSearch({ filters }: { filters: LibraryFilters }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <Popover.Root>
      <Popover.Trigger
        render={<Button variant="ghost" icon={MagnifyingGlassIcon} tooltip="Search models" />}
      />
      <Popover.Portal>
        <Popover.Positioner className="library-popover-positioner" align="end" sideOffset={8}>
          <Popover.Popup className="panel header-search" initialFocus={input} aria-label="Search">
            <form
              role="search"
              onSubmit={(event) => {
                event.preventDefault();
                const search = String(new FormData(event.currentTarget).get("q") ?? "").trim();
                window.location.assign(libraryUrl({ ...filters, search }));
              }}
            >
              <Input
                ref={input}
                aria-label="Search models"
                name="q"
                type="search"
                defaultValue={filters.search}
                maxLength={160}
                placeholder="Search models, files, or labels"
              />
              <Button type="submit">Search</Button>
            </form>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function FilterForm({
  filters,
  activeCategory,
}: {
  filters: LibraryFilters;
  activeCategory: Category | null;
}) {
  const [favorites, setFavorites] = useState(filters.favorites);
  const [tags, setTags] = useState(filters.tags);
  const [categoryOverride, setCategory] = useState<Category | null>();
  const category = categoryOverride === undefined ? activeCategory : categoryOverride;

  return (
    <form
      className="tag-form"
      onSubmit={(event) => {
        event.preventDefault();
        window.location.assign(
          libraryUrl({
            ...filters,
            favorites,
            tags,
            category: category ? String(category.id) : "",
          }),
        );
      }}
    >
      <label className="filter-checkbox">
        <input
          type="checkbox"
          checked={favorites}
          onChange={(event) => setFavorites(event.target.checked)}
        />
        Favorites only
      </label>
      <CategoryPicker
        id="filter-category"
        label="Category"
        category={category}
        onChange={setCategory}
        includeUncategorized
      />
      <TagPicker id="filter-tags" tags={tags} onChange={setTags} filtering />
      <div className="filter-actions">
        <Button
          href={libraryUrl({ search: filters.search, sort: filters.sort })}
          variant="ghost"
          size="sm"
        >
          Clear filters
        </Button>
        <Button type="submit" variant="primary" size="sm">
          Apply filters
        </Button>
      </div>
    </form>
  );
}

type FavoriteResult = { favorite: boolean; failed: Set<string>; total: number };
type BulkEdit = "category" | "tags";

function LibraryPage({ filters, page }: { filters: LibraryFilters; page: number }) {
  const [cardPreview, setCardPreview] = useState(readCardPreviewPreference);
  const { data: organization } = useResource<{ enabled: boolean }>("/api/organization");
  const [selection, setSelection] = useState<Set<string> | "batch" | null>(null);
  const [bulkEdit, setBulkEdit] = useState<BulkEdit | null>(null);
  const [savingFavorites, setSavingFavorites] = useState(false);
  const [favoriteResult, setFavoriteResult] = useState<FavoriteResult>();
  const [version, setVersion] = useState(0);

  const { search, tags, category, sort, favorites } = filters;

  const { data: activeCategory, error: categoryError } = useResource<Category>(
    category && category !== "0" ? `/api/categories/${category}` : null,
  );
  const query = libraryParams({ ...filters, page });
  query.delete("tag");
  if (tags.length) query.set("tags", tags.join(","));
  const listUrl = `/api/models?${query}`;
  const { data, error, setData } = useResource<ModelPage>(listUrl, version);
  const thumbnailsPending = data?.models.some((model) => model.thumbnail_status === "pending");
  useEffect(() => {
    if (!thumbnailsPending) return;
    const controller = new AbortController();
    let timer: number;
    async function refreshThumbnails() {
      if (!document.hidden) {
        try {
          const updated = await request<ModelPage>(listUrl, { signal: controller.signal });
          const cards = new Map(updated.models.map((model) => [model.id, model]));
          if (!controller.signal.aborted) {
            setData(
              (current) =>
                current && {
                  ...current,
                  models: current.models.map((model) => {
                    if (model.thumbnail_status !== "pending") return model;
                    const card = cards.get(model.id);
                    return {
                      ...model,
                      thumbnail_id: card?.thumbnail_id ?? null,
                      thumbnail_status: card?.thumbnail_status ?? "unavailable",
                      preview_file: card?.preview_file ?? null,
                    };
                  }),
                },
            );
          }
        } catch {
          // Keep showing the current page and try again after a transient failure.
        }
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refreshThumbnails, 3000);
    }
    timer = window.setTimeout(refreshThumbnails, 3000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [listUrl, setData, thumbnailsPending, version]);
  const selectedModels =
    selection && selection !== "batch"
      ? (data?.models.filter((model) => selection.has(model.id)) ?? [])
      : [];
  // A failed response can still have changed the model, so retry the same update after refresh.
  const favoriteRetry = favoriteResult?.failed.size ? favoriteResult : undefined;
  const allSelectedFavorites =
    selectedModels.length > 0 && selectedModels.every((model) => model.favorite);
  const favorite = favoriteRetry?.favorite ?? !allSelectedFavorites;
  const isFiltered = Boolean(search || tags.length || category);
  const filterCount = tags.length + Number(Boolean(category)) + Number(favorites);
  const selectedCategory = category
    ? (activeCategory ?? {
        id: Number(category),
        name: category === "0" ? "Uncategorized" : categoryError ? "Unavailable" : "Loading…",
      })
    : null;

  async function saveFavorites() {
    const ids = favoriteRetry ? [...favoriteRetry.failed] : selectedModels.map(({ id }) => id);
    if (savingFavorites || !ids.length) return;
    setSavingFavorites(true);
    const failed = new Set<string>();
    for (const id of ids) {
      try {
        await updateFavorite(id, favorite);
      } catch {
        failed.add(id);
      }
    }
    setData(
      (current) =>
        current && {
          ...current,
          models: current.models.flatMap((model) => {
            if (!ids.includes(model.id) || failed.has(model.id)) return [model];
            return favorites && !favorite ? [] : [{ ...model, favorite }];
          }),
        },
    );
    setSelection(failed);
    setFavoriteResult({ favorite, failed, total: ids.length });
    setVersion((current) => current + 1);
    setSavingFavorites(false);
  }

  return (
    <>
      <div className="page-heading">
        <h1>Model library</h1>
      </div>
      <div className="columns">
        <section aria-label="Models">
          <div className="library-toolbar">
            <Popover.Root>
              <Popover.Trigger
                render={
                  <Button iconTrailing={ChevronDownIcon}>
                    {filterCount ? `Filters (${filterCount})` : "Filters"}
                  </Button>
                }
              />
              <Popover.Portal>
                <Popover.Positioner
                  className="library-popover-positioner"
                  align="start"
                  sideOffset={8}
                >
                  <Popover.Popup className="panel library-filters" aria-label="Library filters">
                    <FilterForm filters={filters} activeCategory={selectedCategory} />
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
            <Dropdown>
              <Dropdown.Trigger>
                <Button
                  type="button"
                  iconTrailing={ChevronDownIcon}
                  aria-label={`Sort models: ${sortOptions[sort]}`}
                >
                  {sortOptions[sort]}
                </Button>
              </Dropdown.Trigger>
              <Dropdown.Menu>
                <Dropdown.RadioGroup
                  value={sort}
                  onValueChange={(value) => {
                    if (value !== sort)
                      window.location.assign(libraryUrl({ ...filters, sort: value }));
                  }}
                >
                  {Object.entries(sortOptions).map(([value, label]) => (
                    <Dropdown.Radio value={value} key={value}>
                      {label}
                    </Dropdown.Radio>
                  ))}
                </Dropdown.RadioGroup>
              </Dropdown.Menu>
            </Dropdown>
            <Dropdown>
              <Dropdown.Trigger>
                <Button type="button" iconTrailing={ChevronDownIcon}>
                  Model cards: {cardPreviewOptions[cardPreview]}
                </Button>
              </Dropdown.Trigger>
              <Dropdown.Menu>
                <Dropdown.RadioGroup
                  value={cardPreview}
                  onValueChange={(value) => {
                    if (value !== "photos" && value !== "renders") return;
                    setCardPreview(value);
                    try {
                      window.localStorage.setItem(cardPreviewStorageKey, value);
                    } catch {
                      // The choice still applies to this page when storage is blocked.
                    }
                  }}
                >
                  {Object.entries(cardPreviewOptions).map(([value, label]) => (
                    <Dropdown.Radio value={value} key={value}>
                      {label}
                    </Dropdown.Radio>
                  ))}
                </Dropdown.RadioGroup>
              </Dropdown.Menu>
            </Dropdown>
            {!!data?.models.length && selection === null && (
              <Button type="button" onClick={() => setSelection(new Set())}>
                Select models
              </Button>
            )}
          </div>
          {search && (
            <p className="tag-filter">
              Search: <strong>{search}</strong>{" "}
              <a className="text-link" href={libraryUrl({ ...filters, search: "" })}>
                Clear search
              </a>
            </p>
          )}
          {filterCount > 0 && (
            <ul className="tag-list library-filter-summary" aria-label="Active filters">
              {favorites && (
                <li>
                  <Badge>Favorites</Badge>
                </li>
              )}
              {selectedCategory && (
                <li>
                  <Badge>{selectedCategory.name}</Badge>
                </li>
              )}
              {tags.map((tag) => (
                <li key={tag}>
                  <Badge color="teal">{tag}</Badge>
                </li>
              ))}
            </ul>
          )}
          {error && (
            <p className="panel error" role="alert">
              {error}
            </p>
          )}
          {!data && !error && <p role="status">Loading library…</p>}
          {selection !== null && (
            <BulkModelActions
              models={selectedModels}
              canOrganize={organization?.enabled === true}
              favorite={favorite}
              savingFavorites={savingFavorites}
              favoriteResult={favoriteResult}
              onFavorite={() => void saveFavorites()}
              bulkEdit={bulkEdit}
              onBulkEdit={setBulkEdit}
              onBulkEditSaved={() => {
                setSelection(new Set());
                setFavoriteResult(undefined);
                setVersion((current) => current + 1);
              }}
              onStart={() => setSelection("batch")}
              onSave={() => setVersion((current) => current + 1)}
              onClose={() => {
                setSelection(null);
                setFavoriteResult(undefined);
              }}
            />
          )}
          {data && (
            <>
              {data.models.length === 0 && (
                <div className="panel empty">
                  {isFiltered || page > 0 ? (
                    <>
                      <h2>No matching models</h2>
                      {isFiltered && <p>Try a different search term or clear a filter.</p>}
                    </>
                  ) : favorites ? (
                    <>
                      <h2>No favorites yet</h2>
                      <p>Open a model and select the heart to see it here.</p>
                    </>
                  ) : (
                    <>
                      <h2>Your library is empty</h2>
                      <p>Upload a model file to see it here.</p>
                    </>
                  )}
                </div>
              )}
              <ul className="model-list">
                {data.models.map((model) => (
                  <li className="panel model-card" key={model.id}>
                    {selection !== null && selection !== "batch" && (
                      <label className="filter-checkbox model-selection">
                        <input
                          type="checkbox"
                          aria-label={`Select ${model.title}`}
                          checked={selection.has(model.id)}
                          disabled={
                            bulkEdit !== null ||
                            savingFavorites ||
                            (!selection.has(model.id) && selectedModels.length >= maxModelSelection)
                          }
                          onChange={(event) => {
                            const next = new Set(selectedModels.map(({ id }) => id));
                            if (event.target.checked) next.add(model.id);
                            else next.delete(model.id);
                            setSelection(next);
                            setFavoriteResult(undefined);
                          }}
                        />
                        Select
                      </label>
                    )}
                    <a className="model-row" href={`/models/${model.id}`}>
                      <CardThumbnail
                        key={`${model.preview_image_id}:${model.thumbnail_id}`}
                        oversized={(model.preview_file?.size ?? 0) > previewByteLimit}
                        imageId={model.preview_image_id ?? null}
                        preference={cardPreview}
                        thumbnailId={model.thumbnail_id}
                        status={model.thumbnail_status}
                      />
                      <strong className="model-title">{model.title}</strong>
                      <Badge>
                        {model.file_count} {model.file_count === 1 ? "file" : "files"}
                      </Badge>
                    </a>
                    {(model.category || model.tags.length > 0) && (
                      <ul className="tag-list" aria-label={`Category and tags for ${model.title}`}>
                        {model.category && (
                          <li>
                            <Badge
                              className="tag-link"
                              render={
                                <a
                                  href={libraryUrl({
                                    ...filters,
                                    category: String(model.category.id),
                                  })}
                                  aria-label={`Category: ${model.category.name}`}
                                />
                              }
                            >
                              {model.category.name}
                            </Badge>
                          </li>
                        )}
                        {model.tags.map((name) => (
                          <li key={name}>
                            <Badge
                              color="teal"
                              className="tag-link"
                              render={
                                <a
                                  href={libraryUrl({
                                    ...filters,
                                    tags: [...new Set([...tags, name])],
                                  })}
                                />
                              }
                            >
                              {name}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
              <Pagination
                page={page}
                hasMore={data.has_more}
                pageUrl={(index) => libraryUrl({ ...filters, page: index })}
              />
            </>
          )}
        </section>
        <Upload />
      </div>
    </>
  );
}

const tagSortOptions = {
  popular: "Most used",
  "least-popular": "Least used",
  name: "Name (A–Z)",
};

function CatalogPage({ kind }: { kind: "tag" | "category" }) {
  const isTag = kind === "tag";
  const path = isTag ? "/tags" : "/categories";
  const heading = isTag ? "Tags" : "Categories";
  const plural = heading.toLowerCase();
  const params = new URLSearchParams(window.location.search);
  const page = currentPage(params);
  const requestedSort = params.get("sort");
  const sort =
    requestedSort === "name" || requestedSort === "least-popular" ? requestedSort : "popular";
  const hideRare = isTag && params.get("hide_rare") === "true";

  function catalogQuery(index: number, tagSort: string = sort, hide = hideRare) {
    const query = new URLSearchParams({ page: String(index) });
    if (isTag) {
      query.set("sort", tagSort);
      if (hide) query.set("hide_rare", "true");
    }
    return query;
  }

  const [version, setVersion] = useState(0);
  const { data, error } = useResource<TagPage | CategoryPage>(
    `/api${path}?${catalogQuery(page)}`,
    version,
  );
  const entries =
    data &&
    ("tags" in data
      ? data.tags.map(({ tag, ...entry }) => ({ ...entry, name: tag }))
      : data.categories);
  const [newName, setNewName] = useState("");
  const [editing, setEditing] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [status, setStatus] = useState("");
  const [merging, setMerging] = useState(false);

  async function changeEntry(method: "POST" | "PATCH" | "DELETE", name: string, id?: number) {
    setBusy(true);
    setActionError("");
    setStatus("");
    try {
      const result = await request<{ tag: string } | Category>(
        id === undefined ? `/api${path}` : `/api${path}/${id}`,
        {
          method,
          ...(method !== "DELETE" && {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(isTag ? { tag: name } : { name }),
          }),
        },
      );
      const savedName = "tag" in result ? result.tag : result.name;
      setVersion((current) => current + 1);
      if (method === "POST") {
        setNewName("");
        setStatus(`Created “${savedName}”.`);
      } else if (method === "PATCH") {
        setEditing(undefined);
        setStatus(`Renamed ${kind} to “${savedName}”.`);
      } else {
        setStatus(`Deleted “${savedName}”.`);
      }
    } catch (failure) {
      setActionError(
        failure instanceof Error ? failure.message : `Could not save the ${kind} change.`,
      );
    } finally {
      setBusy(false);
    }
  }

  function confirmDelete(entry: Category) {
    if (window.confirm(`Delete “${entry.name}” and remove it from every model that uses it?`)) {
      void changeEntry("DELETE", entry.name, entry.id);
    }
  }

  return (
    <>
      <div className="page-heading">
        <h1>{heading}</h1>
        <p>
          Manage shared {plural}, or choose a {kind} to see the models that use it.
        </p>
        {!isTag && (
          <a className="text-link" href={libraryUrl({ category: "0" })}>
            Browse uncategorized models
          </a>
        )}
      </div>
      <form
        className="panel tag-form"
        onSubmit={(event) => {
          event.preventDefault();
          void changeEntry("POST", newName);
        }}
      >
        <label htmlFor="new-name">New {kind} name</label>
        <div className="tag-input-row">
          <Input
            id="new-name"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            placeholder={isTag ? "e.g. kitchen" : "e.g. Workshop"}
            required
            disabled={busy}
          />
          <Button variant="primary" type="submit" disabled={busy || !newName.trim()}>
            Create {kind}
          </Button>
        </div>
        {status && <p role="status">{status}</p>}
        {actionError && (
          <p className="error" role="alert">
            {actionError}
          </p>
        )}
      </form>
      {isTag &&
        (merging ? (
          <TagMerge
            onCancel={() => setMerging(false)}
            onMerged={(destination) => {
              setMerging(false);
              setVersion((current) => current + 1);
              setStatus(`Merged tags into “${destination}”.`);
            }}
          />
        ) : (
          <Button
            type="button"
            onClick={() => {
              setStatus("");
              setActionError("");
              setMerging(true);
            }}
          >
            Start a tag merge
          </Button>
        ))}
      {isTag && (
        <div className="library-toolbar">
          <Dropdown>
            <Dropdown.Trigger>
              <Button
                type="button"
                iconTrailing={ChevronDownIcon}
                aria-label={`Sort tags: ${tagSortOptions[sort]}`}
                disabled={busy || merging || editing !== undefined}
              >
                {tagSortOptions[sort]}
              </Button>
            </Dropdown.Trigger>
            <Dropdown.Menu>
              <Dropdown.RadioGroup
                value={sort}
                onValueChange={(value) => {
                  if (value !== sort) window.location.assign(`${path}?${catalogQuery(0, value)}`);
                }}
              >
                {Object.entries(tagSortOptions).map(([value, label]) => (
                  <Dropdown.Radio value={value} key={value}>
                    {label}
                  </Dropdown.Radio>
                ))}
              </Dropdown.RadioGroup>
            </Dropdown.Menu>
          </Dropdown>
          <label className="filter-checkbox">
            <input
              type="checkbox"
              checked={hideRare}
              disabled={busy || merging || editing !== undefined}
              onChange={(event) => {
                window.location.assign(`${path}?${catalogQuery(0, sort, event.target.checked)}`);
              }}
            />
            Hide tags used by fewer than 2 models
          </label>
        </div>
      )}
      {error && (
        <p className="panel error" role="alert">
          {error}
        </p>
      )}
      {!data && !error && <p role="status">Loading {plural}…</p>}
      {data && entries && (
        <>
          {entries.length === 0 && (
            <p className="panel empty">
              {page > 0
                ? `No ${plural} on this page.`
                : hideRare
                  ? "No tags are used by at least 2 models. Turn off the filter to show all tags."
                  : `Create a ${kind} here before assigning it to a model.`}
            </p>
          )}
          <ul className="model-list">
            {entries.map((entry) => (
              <li className="panel tag-admin-row" key={entry.id}>
                {editing === entry.id ? (
                  <form
                    className="tag-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const name = String(new FormData(event.currentTarget).get("name"));
                      void changeEntry("PATCH", name, entry.id);
                    }}
                  >
                    <label htmlFor={`name-${entry.id}`}>Rename “{entry.name}”</label>
                    <div className="tag-input-row">
                      <Input
                        id={`name-${entry.id}`}
                        name="name"
                        defaultValue={entry.name}
                        required
                        disabled={busy}
                      />
                      <Button type="submit" variant="primary" disabled={busy}>
                        Save name
                      </Button>
                      <Button type="button" onClick={() => setEditing(undefined)} disabled={busy}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : (
                  <>
                    <Badge
                      color={isTag ? "teal" : undefined}
                      className="tag-link"
                      render={
                        <a
                          href={libraryUrl(
                            isTag ? { tags: [entry.name] } : { category: String(entry.id) },
                          )}
                        />
                      }
                    >
                      {entry.name}
                    </Badge>
                    <span>
                      {entry.model_count} {entry.model_count === 1 ? "model" : "models"}
                    </span>
                    <div className="tag-admin-actions">
                      <Button
                        type="button"
                        onClick={() => {
                          setActionError("");
                          setEditing(entry.id);
                        }}
                        disabled={busy}
                        aria-label={`Rename ${entry.name}`}
                      >
                        Rename
                      </Button>
                      <Button
                        type="button"
                        onClick={() => confirmDelete(entry)}
                        disabled={busy}
                        aria-label={`Delete ${entry.name}`}
                      >
                        Delete
                      </Button>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
          <Pagination
            page={page}
            hasMore={data.has_more}
            pageUrl={(index) => `${path}?${catalogQuery(index)}`}
          />
        </>
      )}
    </>
  );
}

function ExistingTagPicker({
  id,
  label,
  excluded,
  disabled,
  helpId,
  onPick,
}: {
  id: string;
  label: string;
  excluded: TagReference[];
  disabled: boolean;
  helpId?: string;
  onPick: (tag: TagReference) => void;
}) {
  const [draft, setDraft] = useState("");
  const search = draft.trim().toLowerCase();
  const tooLong = [...search].length > 48;
  const { data, error } = useResource<TagPage>(
    tooLong ? null : `/api/tags?${new URLSearchParams({ q: search })}`,
  );
  const options = (tooLong ? [] : (data?.tags ?? [])).filter(
    (option) => option.tag.includes(search) && !excluded.some((tag) => option.id === tag.id),
  );

  return (
    <>
      <label htmlFor={id}>{label}</label>
      <Combobox.Root<Tag>
        items={options}
        filter={null}
        itemToStringLabel={(item) => item.tag}
        itemToStringValue={(item) => String(item.id)}
        value={null}
        inputValue={draft}
        disabled={disabled}
        onInputValueChange={setDraft}
        onValueChange={(item) => {
          if (item) {
            onPick({ id: item.id, tag: item.tag });
            setDraft("");
          }
        }}
      >
        <Combobox.Input
          id={id}
          render={<Input />}
          placeholder="Find an existing tag"
          aria-describedby={helpId}
        />
        <Combobox.Portal>
          <Combobox.Positioner className="tag-options-positioner" sideOffset={4}>
            <Combobox.Popup className="panel tag-options">
              <Combobox.Empty>
                {tooLong ? "Tag search is limited to 48 characters." : error || "No matching tags."}
              </Combobox.Empty>
              <Combobox.List>
                {(tag: Tag) => (
                  <Combobox.Item className="tag-option" key={tag.id} value={tag}>
                    {tag.tag}
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </>
  );
}

function TagMerge({
  onCancel,
  onMerged,
}: {
  onCancel: () => void;
  onMerged: (destination: string) => void;
}) {
  const [destination, setDestination] = useState<TagReference>();
  const [sources, setSources] = useState<TagReference[]>([]);
  const [impact, setImpact] = useState<TagMergeImpact>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reviewHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (impact) reviewHeading.current?.focus();
  }, [impact]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!destination || !sources.length || busy) return;

    setBusy(true);
    setError("");
    try {
      const result = await request<TagMergeImpact>(
        impact ? "/api/tags/merge" : "/api/tags/merge/preview",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ destination, sources, ...impact }),
        },
      );
      if (impact) onMerged(destination.tag);
      else setImpact(result);
    } catch (failure) {
      setImpact(undefined);
      setError(failure instanceof Error ? failure.message : "Could not merge tags.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel tag-form" aria-label="Tag merge" onSubmit={submit}>
      {impact ? (
        <>
          <h2 ref={reviewHeading} tabIndex={-1}>
            Review tag merge
          </h2>
          <p>
            Keep: <strong>{destination?.tag}</strong>
          </p>
          <p>Delete these source tags:</p>
          <ul className="tag-list">
            {sources.map((tag) => (
              <li key={tag.id}>
                <Badge color="teal">{tag.tag}</Badge>
              </li>
            ))}
          </ul>
          <p>
            The kept tag will be on {impact.model_count}{" "}
            {impact.model_count === 1 ? "model" : "models"}. Models, files, categories, and other
            tags are kept. This merge cannot be undone.
          </p>
        </>
      ) : (
        <>
          <h2>Merge shared tags</h2>
          <p>Choose the tag to keep and up to 24 source tags to replace with it.</p>
          {destination && (
            <p>
              Keeping: <strong>{destination.tag}</strong>
            </p>
          )}
          <ExistingTagPicker
            id="merge-destination"
            label={destination ? "Replace the destination tag" : "Destination tag to keep"}
            excluded={destination ? [...sources, destination] : sources}
            disabled={busy}
            onPick={setDestination}
          />
          {sources.length > 0 && (
            <ul className="tag-list" aria-label="Selected source tags">
              {sources.map((tag) => (
                <li key={tag.id}>
                  <Badge color="teal" className="tag-badge">
                    {tag.tag}
                    <Badge.Close
                      type="button"
                      aria-label={`Remove ${tag.tag} from sources`}
                      disabled={busy}
                      onClick={() => setSources(sources.filter((source) => source.id !== tag.id))}
                    />
                  </Badge>
                </li>
              ))}
            </ul>
          )}
          <ExistingTagPicker
            id="merge-source"
            label="Source tags to replace"
            excluded={destination ? [...sources, destination] : sources}
            disabled={busy || sources.length >= 24}
            onPick={(tag) => setSources([...sources, tag])}
          />
        </>
      )}
      <div className="tag-admin-actions">
        <Button type="submit" variant="primary" disabled={busy || !destination || !sources.length}>
          {impact ? "Merge tags" : "Review merge"}
        </Button>
        {impact && (
          <Button type="button" disabled={busy} onClick={() => setImpact(undefined)}>
            Back to selection
          </Button>
        )}
        <Button type="button" disabled={busy} onClick={onCancel}>
          Cancel merge
        </Button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function TagPicker({
  id,
  tags,
  disabled = false,
  filtering = false,
  onChange,
}: {
  id: string;
  tags: string[];
  disabled?: boolean;
  filtering?: boolean;
  onChange: (tags: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const search = draft.trim().toLowerCase();
  const { data, error: searchError } = useResource<TagPage>(
    [...search].length <= 48 ? `/api/tags?${new URLSearchParams({ q: search })}` : null,
  );
  const options = (data?.tags ?? [])
    .map(({ tag }) => tag)
    .filter((tag) => tag.includes(search) && !tags.includes(tag));

  return (
    <>
      <label htmlFor={id}>Tags</label>
      {tags.length > 0 && (
        <ul className="tag-list selected-tags" aria-label="Selected tags">
          {tags.map((tag) => (
            <li key={tag}>
              <Badge color="teal" className="tag-badge">
                {tag}
                <Badge.Close
                  aria-label={`Remove ${tag}`}
                  disabled={disabled}
                  onClick={() => {
                    onChange(tags.filter((name) => name !== tag));
                    setError("");
                    input.current?.focus();
                  }}
                />
              </Badge>
            </li>
          ))}
        </ul>
      )}
      <Combobox.Root
        multiple
        items={options}
        filter={null}
        value={tags}
        inputValue={draft}
        disabled={disabled}
        onInputValueChange={setDraft}
        onValueChange={(next) => {
          if (next.length > maxTags) {
            setError(filtering ? "Filter by at most 20 tags." : "Use at most 20 tags per model.");
          } else {
            onChange(next);
            setError("");
          }
          setDraft("");
        }}
      >
        <Combobox.Input
          render={<Input />}
          ref={input}
          id={id}
          placeholder="Find an existing tag"
          aria-describedby={`${id}-help`}
        />
        <Combobox.Portal>
          <Combobox.Positioner className="tag-options-positioner" sideOffset={4}>
            <Combobox.Popup className="panel tag-options">
              <Combobox.Empty>
                {searchError ? "Could not load tags." : "No matching tags."}
              </Combobox.Empty>
              <Combobox.List>
                {(tag: string) => (
                  <Combobox.Item className="tag-option" key={tag} value={tag}>
                    {tag}
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
      <p className="field-help" id={`${id}-help`}>
        {filtering ? (
          "Models must have all selected tags."
        ) : (
          <>
            Select up to 20 existing tags.{" "}
            <a className="text-link" href="/tags">
              Manage tags
            </a>
          </>
        )}
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function CategoryEditor({
  category,
  disabled,
  onChange,
  suggestion = false,
}: {
  category: Category | null;
  disabled: boolean;
  onChange: (category: Category | null) => void;
  suggestion?: boolean;
}) {
  const fieldId = suggestion ? "suggested-category" : "model-category";
  return (
    <>
      <CategoryPicker
        id={fieldId}
        label={suggestion ? "Suggested category" : "Category"}
        category={category}
        disabled={disabled}
        helpId={`${fieldId}-help`}
        onChange={onChange}
      />
      <p className="field-help" id={`${fieldId}-help`}>
        {suggestion ? (
          category ? (
            "Applying will assign this category."
          ) : (
            "No change to the current category."
          )
        ) : (
          <>
            Choose one category.{" "}
            <a className="text-link" href="/categories">
              Manage categories
            </a>
          </>
        )}
      </p>
    </>
  );
}

function CategoryPicker({
  id,
  label,
  category,
  disabled = false,
  includeUncategorized = false,
  helpId,
  onChange,
}: {
  id: string;
  label: string;
  category: Category | null;
  disabled?: boolean;
  includeUncategorized?: boolean;
  helpId?: string;
  onChange: (category: Category | null) => void;
}) {
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const search = draft.trim();
  const { data, error } = useResource<CategoryPage>(
    [...search].length <= 80 ? `/api/categories?${new URLSearchParams({ q: search })}` : null,
  );
  const categories: Category[] = data?.categories ?? [];
  const options = (
    includeUncategorized ? [{ id: 0, name: "Uncategorized" }, ...categories] : categories
  ).filter(
    (option) =>
      option.id !== category?.id && option.name.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <>
      <label htmlFor={id}>{label}</label>
      {category && (
        <div>
          <Badge className="tag-badge">
            {category.name}
            <Badge.Close
              aria-label={`Remove category ${category.name}`}
              disabled={disabled}
              onClick={() => {
                onChange(null);
                input.current?.focus();
              }}
            />
          </Badge>
        </div>
      )}
      <Combobox.Root<Category>
        items={options}
        filter={null}
        value={null}
        inputValue={draft}
        disabled={disabled}
        itemToStringLabel={(option) => option.name}
        onInputValueChange={setDraft}
        onValueChange={(option: Category | null) => {
          if (!option) return;
          setDraft("");
          onChange(option);
        }}
      >
        <Combobox.Input
          render={<Input />}
          ref={input}
          id={id}
          placeholder={category ? "Find a different category" : "Find an existing category"}
          aria-describedby={helpId}
        />
        <Combobox.Portal>
          <Combobox.Positioner className="tag-options-positioner" sideOffset={4}>
            <Combobox.Popup className="panel tag-options">
              <Combobox.Empty>
                {error ? "Could not load categories." : "No matching categories."}
              </Combobox.Empty>
              <Combobox.List>
                {(option: Category) => (
                  <Combobox.Item className="tag-option" key={option.id} value={option}>
                    {option.name}
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </>
  );
}

type OrganizationDraft = {
  base: { revision: number; category_name: string | null; filenames: string[] };
  category: Category | null;
  tags: string[];
  tag_slots: number;
};

function requestOrganization(model: Pick<ModelMetadata, "id" | "revision">, signal?: AbortSignal) {
  return request<OrganizationDraft>(`/api/models/${model.id}/organization`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision: model.revision }),
    signal,
  });
}

type OrganizationTarget = Pick<ModelSummary, "id" | "title">;
type OrganizationEntry = OrganizationTarget &
  (
    | { state: "waiting" | "requesting" | "stopped" | "unchanged" | "applied" | "dismissed" }
    | { state: "ready"; draft: OrganizationDraft }
    | { state: "failed"; message: string }
  );

function BulkCategoryAssignment({
  models,
  onCancel,
  onSaved,
}: {
  models: OrganizationTarget[];
  onCancel: () => void;
  onSaved: (message: string) => void;
}) {
  const [category, setCategory] = useState<Category | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function apply() {
    if (!category || saving || !models.length) return;
    setSaving(true);
    setError("");
    try {
      const { changed } = await request<{ changed: number }>("/api/models/category", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category_id: category.id, model_ids: models.map(({ id }) => id) }),
      });
      onSaved(
        changed
          ? `Assigned “${category.name}” to ${changed} of ${models.length} selected models.`
          : `All selected models already have “${category.name}”.`,
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not assign the category.");
      setSaving(false);
    }
  }

  return (
    <div className="tag-form">
      <p id="bulk-category-help">
        Choose a category for {models.length} selected {models.length === 1 ? "model" : "models"}.
        This replaces any existing category.
      </p>
      <CategoryPicker
        id="bulk-category"
        label="Category"
        helpId="bulk-category-help"
        category={category}
        disabled={saving}
        onChange={setCategory}
      />
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="part-actions">
        <Button
          type="button"
          variant="primary"
          disabled={!category || saving}
          loading={saving}
          onClick={apply}
        >
          Apply category
        </Button>
        <Button type="button" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function BulkTagAddition({
  models,
  onCancel,
  onSaved,
}: {
  models: OrganizationTarget[];
  onCancel: () => void;
  onSaved: (message: string) => void;
}) {
  const [tags, setTags] = useState<TagReference[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function apply() {
    if (!tags.length || saving || !models.length) return;
    setSaving(true);
    setError("");
    try {
      const { changed } = await request<{ changed: number }>("/api/models/tags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model_ids: models.map(({ id }) => id), tags }),
      });
      onSaved(
        changed
          ? `Added tags to ${changed} of ${models.length} selected models.`
          : "All selected models already have the chosen tags.",
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not add tags.");
      setSaving(false);
    }
  }

  return (
    <div className="tag-form">
      <p id="bulk-tags-help">
        Choose up to 20 existing tags for {models.length} selected{" "}
        {models.length === 1 ? "model" : "models"}. Current tags are kept.
      </p>
      <ExistingTagPicker
        id="bulk-tags"
        label="Tags to add"
        helpId="bulk-tags-help"
        excluded={tags}
        disabled={saving || tags.length >= maxTags}
        onPick={(tag) => {
          setTags([...tags, tag]);
          setError("");
        }}
      />
      {tags.length > 0 && (
        <ul className="tag-list selected-tags" aria-label="Tags to add">
          {tags.map(({ id, tag }) => (
            <li key={id}>
              <Badge color="teal" className="tag-badge">
                {tag}
                <Badge.Close
                  aria-label={`Remove ${tag} from this edit`}
                  disabled={saving}
                  onClick={() => {
                    setTags(tags.filter((entry) => entry.id !== id));
                    setError("");
                  }}
                />
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="part-actions">
        <Button
          type="button"
          variant="primary"
          disabled={!tags.length || saving}
          loading={saving}
          onClick={apply}
        >
          Apply tags
        </Button>
        <Button type="button" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function BulkModelActions({
  models,
  canOrganize,
  favorite,
  savingFavorites,
  favoriteResult,
  onFavorite,
  bulkEdit,
  onBulkEdit,
  onBulkEditSaved,
  onStart,
  onSave,
  onClose,
}: {
  models: OrganizationTarget[];
  canOrganize: boolean;
  favorite: boolean;
  savingFavorites: boolean;
  favoriteResult: FavoriteResult | undefined;
  onFavorite: () => void;
  bulkEdit: BulkEdit | null;
  onBulkEdit: (edit: BulkEdit | null) => void;
  onBulkEditSaved: () => void;
  onStart: () => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<OrganizationEntry[]>([]);
  const [editResult, setEditResult] = useState("");
  const [reviewing, setReviewing] = useState<string>();
  const [running, setRunning] = useState(false);
  const runController = useRef<AbortController | null>(null);
  const batchHeading = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const selecting = entries.length === 0;
  const favoriteFailures = favoriteResult?.failed.size ?? 0;
  const favoriteLabel = favorite ? "Add to Favorites" : "Remove from Favorites";
  useEffect(() => () => runController.current?.abort(), []);
  useEffect(() => batchHeading.current?.focus(), [selecting, bulkEdit]);
  useEffect(() => {
    if (reviewing) reviewHeading.current?.focus();
  }, [reviewing]);

  function updateEntry(next: OrganizationEntry) {
    setEntries((current) => current.map((entry) => (entry.id === next.id ? next : entry)));
  }

  function finishEdit(message: string) {
    setEditResult(message);
    onBulkEditSaved();
    onBulkEdit(null);
  }

  async function run(targets: OrganizationTarget[]) {
    if (runController.current) return;
    const controller = new AbortController();
    runController.current = controller;
    setRunning(true);
    for (const { id, title } of targets) {
      if (controller.signal.aborted) break;
      let target = { id, title };
      updateEntry({ ...target, state: "requesting" });
      try {
        const model = await request<Model>(`/api/models/${id}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        target = { id, title: model.title };
        const draft = await requestOrganization(model, controller.signal);
        const hasChanges =
          (draft.category && draft.category.id !== model.category?.id) || draft.tags.length > 0;
        updateEntry(
          hasChanges ? { ...target, state: "ready", draft } : { ...target, state: "unchanged" },
        );
      } catch (failure) {
        updateEntry(
          controller.signal.aborted
            ? { ...target, state: "stopped" }
            : {
                ...target,
                state: "failed",
                message:
                  failure instanceof Error ? failure.message : "Could not suggest organization.",
              },
        );
      }
    }
    runController.current = null;
    setRunning(false);
  }

  const processed = entries.filter(
    ({ state }) => state !== "waiting" && state !== "requesting" && state !== "stopped",
  ).length;
  const hasDrafts = entries.some(({ state }) => state === "ready");
  const labels = {
    waiting: running ? "Waiting" : "Not started",
    requesting: "Requesting suggestion…",
    stopped: "Stopped",
    unchanged: "No changes suggested",
    applied: "Applied",
    dismissed: "Dismissed",
    ready: "Ready to review",
    failed: "Request failed",
  };

  return (
    <section
      className="panel bulk-model-actions"
      data-selecting={selecting && bulkEdit === null}
      aria-labelledby="bulk-model-heading"
    >
      <h2 id="bulk-model-heading" ref={batchHeading} tabIndex={-1}>
        {bulkEdit === "category"
          ? "Assign category"
          : bulkEdit === "tags"
            ? "Add tags"
            : selecting
              ? "Select models on this page"
              : "Organize models with AI"}
      </h2>
      {bulkEdit === "category" ? (
        <BulkCategoryAssignment
          models={models}
          onCancel={() => onBulkEdit(null)}
          onSaved={finishEdit}
        />
      ) : bulkEdit === "tags" ? (
        <BulkTagAddition models={models} onCancel={() => onBulkEdit(null)} onSaved={finishEdit} />
      ) : selecting ? (
        <>
          <p role="status">
            {savingFavorites
              ? favorite
                ? "Adding to Favorites…"
                : "Removing from Favorites…"
              : `${models.length} of ${maxModelSelection} selected`}
          </p>
          <div className="part-actions">
            <Button
              type="button"
              icon={HeartIcon}
              iconVariant={favorite ? "outline" : "solid"}
              color={favorite ? undefined : "red"}
              tooltip={favoriteLabel}
              aria-label={favoriteLabel}
              disabled={savingFavorites || (!models.length && !favoriteFailures)}
              onClick={() => {
                setEditResult("");
                onFavorite();
              }}
            />
            <Button
              type="button"
              disabled={savingFavorites || !models.length}
              onClick={() => {
                setEditResult("");
                onBulkEdit("category");
              }}
            >
              Assign category
            </Button>
            <Button
              type="button"
              disabled={savingFavorites || !models.length}
              onClick={() => {
                setEditResult("");
                onBulkEdit("tags");
              }}
            >
              Add tags
            </Button>
            {canOrganize && (
              <Button
                type="button"
                variant="primary"
                disabled={savingFavorites || !models.length}
                onClick={() => {
                  setEntries(
                    models.map<OrganizationEntry>(({ id, title }) => ({
                      id,
                      title,
                      state: "waiting",
                    })),
                  );
                  onStart();
                  void run(models);
                }}
              >
                Request suggestions
              </Button>
            )}
            <Button type="button" disabled={savingFavorites} onClick={onClose}>
              Cancel selection
            </Button>
          </div>
          {favoriteResult && !savingFavorites && (
            <p
              className={favoriteFailures ? "error" : undefined}
              role={favoriteFailures ? "alert" : "status"}
            >
              {favoriteResult.favorite ? "Favorites confirmed" : "Removed from Favorites"} for{" "}
              {favoriteResult.total - favoriteFailures} of {favoriteResult.total} selected models.
              {favoriteFailures > 0 &&
                ` ${favoriteFailures} ${favoriteFailures === 1 ? "update" : "updates"} failed.`}
            </p>
          )}
        </>
      ) : (
        <>
          <div className="part-actions">
            <p role="status">
              {processed} of {entries.length} models processed
            </p>
            {running && (
              <Button type="button" size="sm" onClick={() => runController.current?.abort()}>
                Stop requests
              </Button>
            )}
          </div>
          {hasDrafts && (
            <p className="field-help">
              If a model changed, dismiss its draft and request a fresh suggestion here.
            </p>
          )}
          <ul className="organization-results">
            {entries.map((entry) => (
              <li key={entry.id}>
                <h3 ref={reviewing === entry.id ? reviewHeading : undefined} tabIndex={-1}>
                  {entry.title}
                </h3>
                <p role={entry.state === "applied" ? "status" : undefined}>{labels[entry.state]}</p>
                {entry.state === "failed" && <p className="error">{entry.message}</p>}
                {entry.state === "ready" &&
                  (reviewing === entry.id ? (
                    <OrganizationReview
                      id={entry.id}
                      draft={entry.draft}
                      onSave={() => {
                        updateEntry({ id: entry.id, title: entry.title, state: "applied" });
                        reviewHeading.current?.focus();
                        setReviewing(undefined);
                        onSave();
                      }}
                      onDismiss={() => {
                        updateEntry({ id: entry.id, title: entry.title, state: "dismissed" });
                        reviewHeading.current?.focus();
                        setReviewing(undefined);
                      }}
                    />
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      disabled={reviewing !== undefined}
                      onClick={() => setReviewing(entry.id)}
                      aria-label={`Review suggestion for ${entry.title}`}
                    >
                      Review
                    </Button>
                  ))}
                {!running &&
                  (entry.state === "waiting" ||
                    entry.state === "stopped" ||
                    entry.state === "failed" ||
                    entry.state === "dismissed") && (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void run([entry])}
                      aria-label={
                        entry.state === "waiting"
                          ? `Request suggestion for ${entry.title}`
                          : `Request again for ${entry.title}`
                      }
                    >
                      {entry.state === "waiting" ? "Request suggestion" : "Request again"}
                    </Button>
                  )}
              </li>
            ))}
          </ul>
          {!running && (
            <div className="part-actions">
              <Button type="button" onClick={onClose} disabled={reviewing !== undefined}>
                {hasDrafts ? "Discard remaining drafts" : "Close batch"}
              </Button>
            </div>
          )}
        </>
      )}
      <div className={selecting && editResult ? undefined : "sr-only"} role="status">
        {selecting && editResult}
      </div>
    </section>
  );
}

function ModelOrganization({
  model,
  busy,
  dirty,
  onApplying,
  onSave,
}: {
  model: ModelMetadata;
  busy: boolean;
  dirty: boolean;
  onApplying: (applying: boolean) => void;
  onSave: (model: ModelMetadata) => void;
}) {
  const { data: status } = useResource<{ enabled: boolean }>("/api/organization");
  const [draft, setDraft] = useState<OrganizationDraft>();
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState("");
  const [applied, setApplied] = useState(false);
  if (!status?.enabled) return null;

  async function suggest() {
    setRequesting(true);
    setError("");
    setApplied(false);
    try {
      setDraft(await requestOrganization(model));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not suggest organization.");
    } finally {
      setRequesting(false);
    }
  }

  return (
    <section className="model-organization" aria-labelledby="model-organization-heading">
      <h3 id="model-organization-heading">AI organization</h3>
      {!draft ? (
        <Button type="button" onClick={suggest} disabled={busy || requesting || dirty}>
          {requesting ? "Requesting suggestion…" : "Suggest organization"}
        </Button>
      ) : (
        <OrganizationReview
          id={model.id}
          draft={draft}
          busy={busy}
          dirty={dirty}
          stale={draft.base.revision !== model.revision}
          onApplying={onApplying}
          onSave={(metadata) => {
            onSave(metadata);
            setDraft(undefined);
            setApplied(true);
          }}
          onDismiss={() => setDraft(undefined)}
        />
      )}
      {applied && <p role="status">Organization applied.</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function OrganizationReview({
  id,
  draft,
  busy = false,
  dirty = false,
  stale = false,
  onApplying,
  onSave,
  onDismiss,
}: {
  id: string;
  draft: OrganizationDraft;
  busy?: boolean;
  dirty?: boolean;
  stale?: boolean;
  onApplying?: (applying: boolean) => void;
  onSave: (model: ModelMetadata) => void;
  onDismiss: () => void;
}) {
  const [tags, setTags] = useState(draft.tags.join(", "));
  const [category, setCategory] = useState(draft.category);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const reviewedTags = tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  const blocked = busy || applying || stale;
  const tooManyTags = reviewedTags.length > draft.tag_slots;
  const canApply = !blocked && !dirty && !tooManyTags && (!!category || reviewedTags.length > 0);

  async function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canApply) return;
    setApplying(true);
    onApplying?.(true);
    setError("");
    try {
      const metadata = await request<ModelMetadata>(`/api/models/${id}/organization`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          base: draft.base,
          category,
          tags: reviewedTags,
        }),
      });
      onSave(metadata);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not apply organization.");
    } finally {
      setApplying(false);
      onApplying?.(false);
    }
  }

  return (
    <form onSubmit={apply} className="organization-review">
      <p className="field-help">
        Review the suggestion before applying. Your existing tags will stay on this model.
      </p>
      <p className="field-help">Current category: {draft.base.category_name ?? "Uncategorized"}</p>
      <CategoryEditor category={category} disabled={blocked} suggestion onChange={setCategory} />
      <label htmlFor="suggested-tags">Tags to add</label>
      <Input
        id="suggested-tags"
        value={tags}
        onChange={(event) => setTags(event.target.value)}
        disabled={blocked || draft.tag_slots === 0}
        maxLength={5 * (48 * 2 + 2)}
        aria-describedby="suggested-tags-help"
      />
      <p className="field-help" id="suggested-tags-help">
        {draft.tag_slots > 0
          ? `Use up to ${draft.tag_slots} tags, separated by commas. New names become shared tags.`
          : "This model already has the maximum of 20 tags."}
      </p>
      {tooManyTags && (
        <p className="error" role="alert">
          Remove tags before applying.
        </p>
      )}
      {stale && (
        <p className="error" role="alert">
          The model changed. Dismiss this draft and request a new suggestion.
        </p>
      )}
      <div className="part-actions">
        <Button type="submit" variant="primary" disabled={!canApply}>
          {applying ? "Applying…" : "Apply"}
        </Button>
        <Button type="button" disabled={applying} onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function ModelDetails({
  model,
  busy,
  locked,
  titleDirty,
  saveMetadata,
  onApplying,
  onSave,
}: {
  model: ModelMetadata;
  busy: boolean;
  locked: boolean;
  titleDirty: boolean;
  saveMetadata: (change: MetadataChange) => Promise<boolean>;
  onApplying: (applying: boolean) => void;
  onSave: (value: ModelMetadata) => void;
}) {
  const [notesDraft, setNotesDraft] = useState<string>();
  const notes = notesDraft ?? model.notes;
  const [notesSaved, setNotesSaved] = useState(false);
  const [notesError, setNotesError] = useState("");
  const [error, setError] = useState("");

  async function saveLabels(change: MetadataChange) {
    setError("");
    try {
      await saveMetadata(change);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Saving failed.");
    }
  }

  const saveNotes = useEffectEvent((value: string) => saveMetadata({ notes: value.trim() }));
  useEffect(() => {
    if (notesDraft === undefined || locked) return;
    let superseded = false;
    const debounce = window.setTimeout(async () => {
      try {
        if ((await saveNotes(notesDraft)) && !superseded) {
          setNotesSaved(true);
        }
      } catch (failure) {
        if (!superseded) {
          setNotesError(failure instanceof Error ? failure.message : "Could not save notes.");
        }
      }
    }, 1000);
    return () => {
      superseded = true;
      window.clearTimeout(debounce);
    };
  }, [notesDraft, locked]);
  useEffect(() => {
    if (!notesSaved) return;
    const hideCheck = window.setTimeout(() => setNotesSaved(false), 1000);
    return () => window.clearTimeout(hideCheck);
  }, [notesSaved]);

  return (
    <section id="model-details" className="panel metadata-panel" aria-labelledby="metadata-heading">
      <h2 id="metadata-heading">Model details</h2>
      <div className="metadata-fields">
        <div className="notes-heading">
          <label htmlFor="model-notes">Notes</label>
          <span className="notes-saved" data-visible={notesSaved} role="status">
            <CheckIcon className="size-5" aria-hidden="true" />
            {notesSaved && <span className="sr-only">Notes saved.</span>}
          </span>
        </div>
        <Textarea
          id="model-notes"
          value={notes}
          maxLength={4000}
          rows={4}
          placeholder="Print settings, material, or anything you want to remember"
          disabled={locked}
          onChange={(event) => {
            setNotesDraft(event.target.value);
            setNotesSaved(false);
            setNotesError("");
          }}
        />
        {notesError && (
          <p className="error" role="alert">
            {notesError}
          </p>
        )}
        <CategoryEditor
          category={model.category}
          disabled={busy}
          onChange={(category) => void saveLabels({ category_id: category?.id ?? null })}
        />
        <TagPicker
          id="model-tags"
          tags={model.tags}
          disabled={busy}
          onChange={(tags) => void saveLabels({ tags })}
        />
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
      <ModelOrganization
        model={model}
        busy={busy}
        dirty={titleDirty || notes.trim() !== model.notes}
        onApplying={onApplying}
        onSave={onSave}
      />
    </section>
  );
}

function fileKind(name: string) {
  if (/\.(stl|3mf|step|stp)$/i.test(name)) return "3D";
  if (/\.sc$/i.test(name)) return "SolidCraft";
  if (/\.(txt|md)$/i.test(name)) return "Text";
  return "Image";
}

function fileLabel(file: ModelFile) {
  return file.folder ? `${file.folder}/${file.name}` : file.name;
}

function TextPreview({ url }: { url: string }) {
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error("Could not load the text preview.");
        return response.text();
      })
      .then((value) => {
        if (!controller.signal.aborted) setText(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [url]);

  if (failed) return <p role="alert">Could not preview this note. You can still download it.</p>;
  if (text === undefined) return <p role="status">Loading note…</p>;
  return <pre className="text-preview">{text}</pre>;
}

function FilePreview({ file }: { file: ModelFile }) {
  const [imageFailed, setImageFailed] = useState(false);
  const kind = fileKind(file.name);
  const url = `/api/files/${file.id}`;
  const limit = kind === "Text" ? 256 * 1024 : previewByteLimit;

  if (kind === "SolidCraft") {
    return (
      <p className="panel">
        Download the original file to open it in SolidCraft. Add an STL, 3MF, or STEP export to
        preview the design here.
      </p>
    );
  }
  if (file.size > limit) {
    return (
      <p className="panel">
        This file exceeds the {kind === "Text" ? "256 KiB" : "24 MiB"} preview limit. You can still
        download it.
      </p>
    );
  }
  if (kind === "3D") {
    return (
      <section aria-label="3D preview">
        <Suspense fallback={<p role="status">Loading 3D viewer…</p>}>
          <Viewer url={url} name={fileLabel(file)} />
        </Suspense>
      </section>
    );
  }
  return (
    <section className="panel attachment-preview" aria-label={`${kind} preview`}>
      <h2>{fileLabel(file)}</h2>
      {kind === "Text" ? (
        <TextPreview url={url} />
      ) : imageFailed ? (
        <p role="alert">Could not preview this picture. You can still download it.</p>
      ) : (
        <img src={url} alt={fileLabel(file)} onError={() => setImageFailed(true)} />
      )}
    </section>
  );
}

function AppendFiles({
  model,
  uploading,
  disabled,
  onUploading,
  onSave,
}: {
  model: Model;
  uploading: boolean;
  disabled: boolean;
  onUploading: (uploading: boolean) => void;
  onSave: (files: ModelFile[]) => void;
}) {
  const [files, setFiles] = useState<QueuedFile[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const remaining = maxModelFiles - model.files.length;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const count = files.length;
    if (disabled || !count) return;
    setError("");
    setMessage("");
    if (count > remaining) {
      setError(`Choose at most ${remaining} ${remaining === 1 ? "file" : "files"}.`);
      return;
    }

    onUploading(true);
    try {
      const result = await request<{ files: ModelFile[] }>(`/api/models/${model.id}/files`, {
        method: "POST",
        body: uploadBody(event.currentTarget, files),
      });
      setFiles([]);
      onSave(result.files);
      setMessage(count === 1 ? "1 file added." : `${count} files added.`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not add files.");
    } finally {
      onUploading(false);
    }
  }

  return (
    <div className="append-files">
      {remaining > 0 ? (
        <form onSubmit={submit}>
          <UploadFilePicker
            disabled={disabled}
            files={files}
            maxFiles={remaining}
            help={`Add up to ${remaining} more ${remaining === 1 ? "file" : "files"} to this model.`}
            onChange={(next) => {
              setFiles(next);
              setError("");
              setMessage("");
            }}
            onError={(message) => {
              setError(message);
              setMessage("");
            }}
          />
          <Button variant="primary" type="submit" disabled={disabled || !files.length}>
            {uploading ? "Adding files…" : "Add files"}
          </Button>
        </form>
      ) : (
        <p className="field-help">This model has the maximum of {maxModelFiles} files.</p>
      )}
      {message && <p role="status">{message}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function ModelPage({ id }: { id: string }) {
  const { data, error, setData } = useResource<Model>(`/api/models/${id}`);
  const savedMetadata = useRef<ModelMetadata>(undefined);
  const metadataQueue = useRef(Promise.resolve());
  const [metadataWrites, setMetadataWrites] = useState(0);
  const [applying, setApplying] = useState(false);
  const [titleDraft, setTitleDraft] = useState<string>();
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleError, setTitleError] = useState("");
  const titleInput = useRef<HTMLInputElement>(null);
  const titleButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [savingFavorite, setSavingFavorite] = useState(false);
  const [favoriteError, setFavoriteError] = useState("");
  const [savingCover, setSavingCover] = useState(false);
  const [coverError, setCoverError] = useState("");
  const [selected, setSelected] = useState<number>();
  const [fileChange, setFileChange] = useState<"append" | number>();
  const [fileToDelete, setFileToDelete] = useState<ModelFile>();
  const deleteFileButton = useRef<HTMLButtonElement>(null);
  const [fileError, setFileError] = useState<{ id: number; message: string }>();
  const [fileStatus, setFileStatus] = useState("");
  const parts =
    data?.files.filter((file) => ["3D", "SolidCraft"].includes(fileKind(file.name))) ?? [];
  const eligiblePictures =
    data?.files.filter(
      (file) => fileKind(file.name) === "Image" && file.size <= previewByteLimit,
    ) ?? [];
  const coverPictures = eligiblePictures.map((file, index) => {
    const label = fileLabel(file);
    return {
      id: file.id,
      label: eligiblePictures.some((other) => other.id !== file.id && fileLabel(other) === label)
        ? `${label} (picture ${index + 1})`
        : label,
    };
  });
  const manualCover = coverPictures.find((file) => file.id === data?.cover_file_id);
  const onlyPartId = parts.length === 1 ? parts[0].id : undefined;
  const activeFile =
    data?.files.find((file) => file.id === selected) ??
    parts.find((file) => fileKind(file.name) === "3D") ??
    parts[0] ??
    data?.files[0];
  const editingTitle = titleDraft !== undefined;
  const locked = applying || deleting;
  const metadataBusy = locked || metadataWrites > 0;

  function updateMetadata(metadata: ModelMetadata) {
    savedMetadata.current = metadata;
    setData((current) => current && { ...current, ...metadata });
  }

  async function saveMetadata(change: MetadataChange) {
    setMetadataWrites((count) => count + 1);
    // Each write uses the last acknowledged revision and leaves unrelated drafts alone.
    const write = metadataQueue.current.then(async () => {
      const current = savedMetadata.current ?? data;
      if (!current) return false;
      if (change.notes === current.notes || change.title === current.title) return false;
      const metadata = await request<ModelMetadata>(`/api/models/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: current.title,
          notes: current.notes,
          revision: current.revision,
          ...change,
        }),
      });
      updateMetadata(metadata);
      return true;
    });
    metadataQueue.current = write.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await write;
    } finally {
      setMetadataWrites((count) => count - 1);
    }
  }

  async function saveTitle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (titleDraft === undefined || savingTitle || locked) return;
    const title = titleDraft.trim();
    if (!title) {
      setTitleError("Enter a model name.");
      titleInput.current?.focus();
      return;
    }
    setSavingTitle(true);
    setTitleError("");
    try {
      await saveMetadata({ title });
      setTitleDraft(undefined);
      titleButton.current?.focus();
    } catch (failure) {
      setTitleError(failure instanceof Error ? failure.message : "Could not save the model name.");
    } finally {
      setSavingTitle(false);
    }
  }

  async function deleteModel() {
    if (metadataBusy) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await checkedRequest(`/api/models/${id}`, { method: "DELETE" });
      window.location.replace("/");
    } catch (failure) {
      setDeleteError(failure instanceof Error ? failure.message : "Could not delete the model.");
      setDeleting(false);
    }
  }

  async function setFavorite(favorite: boolean) {
    setSavingFavorite(true);
    setFavoriteError("");
    try {
      await updateFavorite(id, favorite);
      setData((current) => current && { ...current, favorite });
    } catch (failure) {
      setFavoriteError(failure instanceof Error ? failure.message : "Could not update favorite.");
    } finally {
      setSavingFavorite(false);
    }
  }

  async function setCover(fileId: number | null) {
    if (savingCover || fileChange !== undefined || deleting || fileId === data?.cover_file_id)
      return;
    setSavingCover(true);
    setCoverError("");
    try {
      await checkedRequest(`/api/models/${id}/cover`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_id: fileId }),
      });
      setData((current) => current && { ...current, cover_file_id: fileId });
    } catch (failure) {
      setCoverError(
        failure instanceof Error ? failure.message : "Could not update the card cover.",
      );
    } finally {
      setSavingCover(false);
    }
  }

  async function deleteFile(file: ModelFile) {
    setFileToDelete(undefined);
    setFileChange(file.id);
    setFileError(undefined);
    setFileStatus("");
    try {
      await checkedRequest(`/api/models/${id}/files/${file.id}`, { method: "DELETE" });
      setData(
        (current) =>
          current && {
            ...current,
            cover_file_id: current.cover_file_id === file.id ? null : current.cover_file_id,
            files: current.files.filter((entry) => entry.id !== file.id),
          },
      );
      setFileStatus(`Deleted “${fileLabel(file)}”.`);
    } catch (failure) {
      setFileError({
        id: file.id,
        message: failure instanceof Error ? failure.message : "Could not delete the file.",
      });
    } finally {
      setFileChange(undefined);
    }
  }

  useEffect(() => {
    if (data) document.title = `${data.title} · Makerbucket`;
  }, [data]);
  useEffect(() => {
    if (editingTitle) titleInput.current?.focus();
  }, [editingTitle]);

  return (
    <>
      <div className="page-heading">
        <a className="text-link" href="/">
          ← Back to library
        </a>
        {data ? (
          <form className="model-heading" onSubmit={saveTitle}>
            <h1 className="model-heading-title">
              {editingTitle ? (
                <input
                  ref={titleInput}
                  className="model-heading-input"
                  aria-label="Model name"
                  aria-invalid={Boolean(titleError)}
                  aria-describedby={titleError ? "model-title-error" : undefined}
                  value={titleDraft}
                  maxLength={160}
                  required
                  readOnly={savingTitle || locked}
                  onChange={(event) => {
                    setTitleDraft(event.target.value);
                    setTitleError("");
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !savingTitle) {
                      event.preventDefault();
                      setTitleDraft(undefined);
                      setTitleError("");
                      titleButton.current?.focus();
                    }
                  }}
                />
              ) : (
                <span title={data.title}>{data.title.replace(/[\r\n]/g, "")}</span>
              )}
            </h1>
            <div className="model-heading-actions">
              <Button
                ref={titleButton}
                type={editingTitle ? "submit" : "button"}
                variant="ghost"
                icon={editingTitle ? CheckIcon : PencilSquareIcon}
                iconVariant="outline"
                tooltip={editingTitle ? "Save model name" : "Edit model name"}
                aria-disabled={savingTitle || locked}
                onClick={(event) => {
                  if (editingTitle) return;
                  event.preventDefault();
                  if (!locked) setTitleDraft(data.title);
                }}
              />
              <Button
                type="button"
                variant="ghost"
                color={data.favorite ? "red" : undefined}
                icon={HeartIcon}
                iconVariant={data.favorite ? "solid" : "outline"}
                aria-pressed={data.favorite}
                tooltip="Favorite"
                disabled={savingFavorite || deleting}
                onClick={() => void setFavorite(!data.favorite)}
              />
              <Button
                ref={deleteButton}
                type="button"
                variant="ghost"
                color="red"
                icon={TrashIcon}
                iconVariant="outline"
                tooltip="Delete model"
                disabled={metadataBusy}
                onClick={() => {
                  setDeleteError("");
                  setConfirmDelete(true);
                }}
              />
            </div>
          </form>
        ) : (
          <h1>Model details</h1>
        )}
        {titleError && (
          <p id="model-title-error" className="error" role="alert">
            {titleError}
          </p>
        )}
        {favoriteError && (
          <p className="error" role="alert">
            {favoriteError}
          </p>
        )}
      </div>
      {error && (
        <p className="panel error" role="alert">
          {error}
        </p>
      )}
      {!data && !error && <p role="status">Loading model…</p>}
      {data && (
        <Modal
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          finalFocus={deleteButton}
          aria-labelledby="delete-model-heading"
          aria-describedby="delete-model-description"
          closable={!deleting}
          dismissible={!deleting}
          escapable={!deleting}
          className="w-96 max-w-full"
        >
          <div className="space-y-6">
            <div>
              <Heading id="delete-model-heading" size="lg">
                Delete model?
              </Heading>
              <Text id="delete-model-description" className="mt-2 wrap-anywhere">
                Permanently delete “{data.title}” and all its files and attachments?
              </Text>
            </div>
            {deleteError && (
              <p className="error" role="alert">
                {deleteError}
              </p>
            )}
            <div className="flex gap-2">
              <Spacer />
              <Modal.Close>
                <Button variant="ghost" disabled={deleting}>
                  Cancel
                </Button>
              </Modal.Close>
              <Button
                variant="danger"
                disabled={metadataBusy}
                loading={deleting}
                onClick={() => void deleteModel()}
              >
                Delete model
              </Button>
            </div>
          </div>
        </Modal>
      )}
      <Modal
        open={fileToDelete !== undefined}
        onOpenChange={(open) => {
          if (!open) setFileToDelete(undefined);
        }}
        finalFocus={deleteFileButton}
        aria-labelledby="delete-file-heading"
        aria-describedby="delete-file-description"
        className="w-96 max-w-full"
      >
        <div className="space-y-6">
          <div>
            <Heading id="delete-file-heading" size="lg">
              Delete file?
            </Heading>
            <Text id="delete-file-description" className="mt-2 wrap-anywhere">
              Permanently delete “{fileToDelete && fileLabel(fileToDelete)}” from this model?
            </Text>
          </div>
          <div className="flex gap-2">
            <Spacer />
            <Modal.Close>
              <Button variant="ghost">Cancel</Button>
            </Modal.Close>
            <Button variant="danger" onClick={() => fileToDelete && void deleteFile(fileToDelete)}>
              Delete file
            </Button>
          </div>
        </div>
      </Modal>
      {data && (
        <div className="columns">
          <div className="model-main">
            {activeFile && <FilePreview key={activeFile.id} file={activeFile} />}
            <ModelDetails
              model={data}
              busy={metadataBusy}
              locked={locked}
              titleDirty={editingTitle && titleDraft.trim() !== data.title}
              saveMetadata={saveMetadata}
              onApplying={setApplying}
              onSave={updateMetadata}
            />
          </div>
          <section className="panel parts-panel" aria-label="Files and attachments">
            <h2>Files and attachments</h2>
            <Button href={`/api/models/${id}/download.zip`} download="">
              Download all as ZIP
            </Button>
            {coverPictures.length > 0 && (
              <div className="mt-3 space-y-1">
                <Dropdown>
                  <Dropdown.Trigger>
                    <Button
                      type="button"
                      iconTrailing={ChevronDownIcon}
                      disabled={fileChange !== undefined || deleting}
                    >
                      Card cover
                    </Button>
                  </Dropdown.Trigger>
                  <Dropdown.Menu className="max-w-[min(24rem,calc(100vw_-_2rem))]">
                    <Dropdown.RadioGroup
                      value={manualCover ? String(manualCover.id) : "automatic"}
                      onValueChange={(value) =>
                        void setCover(value === "automatic" ? null : Number(value))
                      }
                    >
                      <Dropdown.Radio value="automatic" disabled={savingCover}>
                        Automatic (first eligible picture)
                      </Dropdown.Radio>
                      {coverPictures.map((file) => (
                        <Dropdown.Radio
                          key={file.id}
                          value={String(file.id)}
                          disabled={savingCover}
                        >
                          <span className="min-w-0 wrap-anywhere">{file.label}</span>
                        </Dropdown.Radio>
                      ))}
                    </Dropdown.RadioGroup>
                  </Dropdown.Menu>
                </Dropdown>
                <p className="field-help wrap-anywhere" role="status">
                  {savingCover
                    ? "Saving card cover…"
                    : manualCover
                      ? `Card cover: ${manualCover.label}`
                      : "Automatic: first eligible picture"}
                </p>
                {coverError && (
                  <p className="error" role="alert">
                    {coverError}
                  </p>
                )}
              </div>
            )}
            {fileStatus && <p role="status">{fileStatus}</p>}
            <ul>
              {data.files.map((file) => (
                <li key={file.id} className="part">
                  <div>
                    <strong>{fileLabel(file)}</strong>
                    <span>
                      {file.size < 1024
                        ? `${file.size} B`
                        : file.size < 1024 * 1024
                          ? `${(file.size / 1024).toFixed(1)} KiB`
                          : `${(file.size / (1024 * 1024)).toFixed(1)} MiB`}
                    </span>
                  </div>
                  <div className="part-actions">
                    {fileKind(file.name) !== "SolidCraft" && (
                      <Button
                        className="w-24 shrink-0"
                        type="button"
                        aria-pressed={file.id === activeFile?.id}
                        disabled={file.id === activeFile?.id}
                        onClick={() => setSelected(file.id)}
                      >
                        {file.id === activeFile?.id ? "Selected" : "Preview"}
                      </Button>
                    )}
                    <Button
                      href={`/api/files/${file.id}`}
                      download={file.name}
                      variant="ghost"
                      icon={ArrowDownTrayIcon}
                      iconVariant="outline"
                      tooltip={`Download ${fileLabel(file)}`}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      color="red"
                      icon={TrashIcon}
                      iconVariant="outline"
                      tooltip={`Delete ${fileLabel(file)}`}
                      loading={fileChange === file.id}
                      disabled={fileChange !== undefined || savingCover || file.id === onlyPartId}
                      onClick={(event) => {
                        deleteFileButton.current = event.currentTarget;
                        setFileToDelete(file);
                      }}
                    />
                  </div>
                  {file.id === onlyPartId && (
                    <p className="field-help">Keep at least one 3D file.</p>
                  )}
                  {fileError?.id === file.id && (
                    <p className="error" role="alert">
                      {fileError.message}
                    </p>
                  )}
                </li>
              ))}
            </ul>
            <AppendFiles
              model={data}
              uploading={fileChange === "append"}
              disabled={fileChange !== undefined || savingCover}
              onUploading={(uploading) => {
                if (uploading) {
                  setFileError(undefined);
                  setFileStatus("");
                }
                setFileChange(uploading ? "append" : undefined);
              }}
              onSave={(files) => setData((current) => current && { ...current, files })}
            />
          </section>
        </div>
      )}
    </>
  );
}

export function App() {
  const path = window.location.pathname;
  const model = /^\/models\/([a-zA-Z0-9-]+)$/.exec(path);
  const catalog = path === "/tags" ? "tag" : path === "/categories" ? "category" : null;
  const isStorage = path === "/storage";
  const params = new URLSearchParams(window.location.search);
  const filters = readLibraryFilters(params);
  const isLibrary = !model && !catalog && !isStorage;
  const navItems = [
    {
      label: "Library",
      icon: HomeIcon,
      href: "/",
      current: isLibrary,
    },
    { label: "Tags", icon: TagIcon, href: "/tags", current: catalog === "tag" },
    { label: "Categories", icon: FolderIcon, href: "/categories", current: catalog === "category" },
    { label: "Storage", icon: CircleStackIcon, href: "/storage", current: isStorage },
  ];
  const logo = <span aria-hidden="true">M</span>;
  const logoClassName = "bg-[#14665a] text-sm font-bold text-white";

  return (
    <>
      <Header
        container
        className="border-b border-zinc-200 bg-zinc-50 antialiased [&>div]:max-w-296 [&>div]:px-4"
      >
        <Sidebar.Toggle
          className="me-2 lg:hidden"
          icon={Bars2Icon}
          inset="left"
          aria-label="Open navigation"
          aria-controls="mobile-navigation"
        />
        <Brand href="/" name="Makerbucket" logo={logo} logoClassName={logoClassName} />
        <Navbar className="-mb-px max-lg:hidden" aria-label="Main navigation">
          {navItems.map(({ label, ...item }) => (
            <Navbar.Item key={label} {...item}>
              {label}
            </Navbar.Item>
          ))}
          <Separator vertical variant="subtle" className="ms-2 self-stretch" />
        </Navbar>
        <Spacer />
        <HeaderSearch filters={isLibrary ? filters : readLibraryFilters(new URLSearchParams())} />
      </Header>
      <Sidebar
        id="mobile-navigation"
        sticky
        collapsible="mobile"
        breakpoint="64rem"
        className="border-e border-zinc-200 bg-zinc-50 antialiased lg:hidden"
      >
        <Sidebar.Header>
          <Sidebar.Brand href="/" name="Makerbucket" logo={logo} logoClassName={logoClassName} />
          <Sidebar.Toggle icon={XMarkIcon} aria-label="Close navigation" />
        </Sidebar.Header>
        <Sidebar.Nav aria-label="Main navigation">
          {navItems.map(({ label, ...item }) => (
            <Sidebar.Item key={label} {...item}>
              {label}
            </Sidebar.Item>
          ))}
        </Sidebar.Nav>
      </Sidebar>
      <main className="shell">
        {model ? (
          <ModelPage id={model[1]} />
        ) : catalog ? (
          <CatalogPage kind={catalog} />
        ) : isStorage ? (
          <StoragePage />
        ) : (
          <LibraryPage filters={filters} page={currentPage(params)} />
        )}
      </main>
    </>
  );
}
