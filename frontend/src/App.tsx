import { Badge, Button, Input, Textarea } from "@fluxui-dev/react";
import { lazy, Suspense, useEffect, useState, type FormEvent } from "react";

const Viewer = lazy(() => import("./Viewer"));
const previewByteLimit = 24 * 1024 * 1024;

type Part = { id: number; name: string; size: number };
type ModelMetadata = { id: string; title: string; notes: string; revision: number };
type Model = ModelMetadata & { files: Part[] };
type ModelSummary = { id: string; title: string; file_count: number };
type ModelPage = { models: ModelSummary[]; has_more: boolean };

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error((await response.text()) || `Request failed (${response.status}).`);
  }
  return response.json();
}

function useResource<T>(url: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    request<T>(url, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setData(value);
      })
      .catch((failure: Error) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [url]);

  return { data, error, setData };
}

function Upload() {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setUploading(true);
    try {
      const model = await request<Model>("/api/models", {
        method: "POST",
        body: new FormData(event.currentTarget),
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
      <p>Upload STL, 3MF, or STEP files. Group several parts into a single model.</p>
      <form onSubmit={submit}>
        <label htmlFor="title">
          Model name <span>(optional)</span>
        </label>
        <Input
          id="title"
          name="title"
          placeholder="Defaults to the first filename"
          maxLength={160}
        />
        <label htmlFor="files">Model files</label>
        <input
          id="files"
          name="files"
          type="file"
          accept=".stl,.3mf,.step,.stp"
          multiple
          required
        />
        <p className="field-help">Up to 32 files, 128 MiB each, 256 MiB per upload.</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <Button type="submit" variant="primary" disabled={uploading}>
          {uploading ? "Uploading…" : "Upload model"}
        </Button>
      </form>
    </aside>
  );
}

function LibraryPage() {
  const params = new URLSearchParams(window.location.search);
  const search = params.get("q") ?? "";
  const parsedPage = Number(params.get("page") ?? "0");
  const page =
    Number.isSafeInteger(parsedPage) && parsedPage > 0 && parsedPage <= 0xffffffff ? parsedPage : 0;
  const { data, error } = useResource<ModelPage>(
    `/api/models?${new URLSearchParams({
      q: search,
      page: String(page),
    })}`,
  );

  function pageUrl(index: number) {
    return `/?${new URLSearchParams({ q: search, page: String(index) })}`;
  }

  return (
    <>
      <div className="page-heading">
        <p className="eyebrow">Shared workspace</p>
        <h1>Model library</h1>
        <p>Find, preview, and download your family’s 3D print files.</p>
      </div>
      <div className="columns">
        <section aria-label="Models">
          <form className="search" action="/">
            <Input
              aria-label="Search models"
              name="q"
              type="search"
              defaultValue={search}
              maxLength={160}
              placeholder="Search names, notes, or filenames"
            />
            <Button type="submit">Search</Button>
            {search && (
              <a className="text-link" href="/">
                Clear
              </a>
            )}
          </form>
          {error && (
            <p className="panel error" role="alert">
              {error}
            </p>
          )}
          {!data && !error && <p role="status">Loading library…</p>}
          {data && (
            <>
              {data.models.length === 0 && (
                <div className="panel empty">
                  <h2>{search ? "No matching models" : "Your library is empty"}</h2>
                  <p>
                    {search
                      ? "Try a different search term."
                      : "Upload a model file to see it here."}
                  </p>
                </div>
              )}
              <ul className="model-list">
                {data.models.map((model) => (
                  <li key={model.id}>
                    <a className="panel model-row" href={`/models/${model.id}`}>
                      <strong>{model.title}</strong>
                      <Badge>
                        {model.file_count} {model.file_count === 1 ? "file" : "files"}
                      </Badge>
                    </a>
                  </li>
                ))}
              </ul>
              {(page > 0 || data.has_more) && (
                <nav className="pagination" aria-label="Library pages">
                  {page > 0 && (
                    <a className="text-link" href={pageUrl(page - 1)}>
                      Previous
                    </a>
                  )}
                  <span>Page {page + 1}</span>
                  {data.has_more && (
                    <a className="text-link" href={pageUrl(page + 1)}>
                      Next
                    </a>
                  )}
                </nav>
              )}
            </>
          )}
        </section>
        <Upload />
      </div>
    </>
  );
}

function ModelDetails({
  model,
  onSave,
}: {
  model: ModelMetadata;
  onSave: (value: ModelMetadata) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const metadata = await request<ModelMetadata>(`/api/models/${model.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: fields.get("title"),
          notes: fields.get("notes"),
          revision: model.revision,
        }),
      });
      onSave(metadata);
      setSaved(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Saving failed.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section id="model-details" className="panel metadata-panel" aria-labelledby="metadata-heading">
      <h2 id="metadata-heading">Model details</h2>
      <form key={model.revision} onSubmit={submit} onChange={() => setSaved(false)}>
        <label htmlFor="model-title">Model name</label>
        <Input
          id="model-title"
          name="title"
          defaultValue={model.title}
          maxLength={160}
          required
          disabled={saving}
        />
        <label htmlFor="model-notes">Notes</label>
        <Textarea
          id="model-notes"
          name="notes"
          defaultValue={model.notes}
          maxLength={4000}
          rows={4}
          placeholder="Print settings, material, or anything you want to remember"
          disabled={saving}
        />
        <div className="part-actions">
          <Button variant="primary" type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save details"}
          </Button>
          {saved && <p role="status">Details saved.</p>}
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

function ModelPage({ id }: { id: string }) {
  const { data, error, setData } = useResource<Model>(`/api/models/${id}`);
  const [selected, setSelected] = useState<number>();
  const part = data?.files.find((item) => item.id === selected) ?? data?.files[0];

  useEffect(() => {
    if (data) document.title = `${data.title} · Makerbucket`;
  }, [data]);

  return (
    <>
      <div className="page-heading">
        <a className="text-link" href="/">
          ← Back to library
        </a>
        <h1>{data?.title ?? "Model details"}</h1>
        {data && (
          <a className="text-link" href="#model-details">
            Edit details
          </a>
        )}
      </div>
      {error && (
        <p className="panel error" role="alert">
          {error}
        </p>
      )}
      {!data && !error && <p role="status">Loading model…</p>}
      {data && part && (
        <div className="columns">
          <div className="model-main">
            <section aria-label="3D preview">
              {part.size > previewByteLimit ? (
                <p className="panel">
                  This part exceeds the 24 MiB preview limit. You can still download it.
                </p>
              ) : (
                <Suspense fallback={<p role="status">Loading 3D viewer…</p>}>
                  <Viewer key={part.id} url={`/api/files/${part.id}`} name={part.name} />
                </Suspense>
              )}
            </section>
            <ModelDetails
              model={data}
              onSave={(fields) => {
                setData((current) => current && { ...current, ...fields });
              }}
            />
          </div>
          <section className="panel parts-panel" aria-label="Model files">
            <h2>Model files</h2>
            <ul>
              {data.files.map((file) => (
                <li key={file.id} className="part">
                  <div>
                    <strong>{file.name}</strong>
                    <span>
                      {file.size < 1024
                        ? `${file.size} B`
                        : file.size < 1024 * 1024
                          ? `${(file.size / 1024).toFixed(1)} KiB`
                          : `${(file.size / (1024 * 1024)).toFixed(1)} MiB`}
                    </span>
                  </div>
                  <div className="part-actions">
                    <Button
                      type="button"
                      aria-pressed={file.id === part.id}
                      onClick={() => setSelected(file.id)}
                    >
                      {file.id === part.id ? "Selected" : "Preview"}
                    </Button>
                    <a className="text-link" href={`/api/files/${file.id}`} download={file.name}>
                      Download
                    </a>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
    </>
  );
}

export function App() {
  const model = /^\/models\/([a-zA-Z0-9-]+)$/.exec(window.location.pathname);
  return (
    <>
      <header className="site-header">
        <div className="shell">
          <a href="/" className="brand">
            <span aria-hidden="true">M</span> Makerbucket
          </a>
        </div>
      </header>
      <main className="shell">{model ? <ModelPage id={model[1]} /> : <LibraryPage />}</main>
    </>
  );
}
