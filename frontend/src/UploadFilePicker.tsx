import { Button } from "@fluxui-dev/react";
import { ArrowUpTrayIcon, XMarkIcon } from "@fluxui-dev/react/icons";
import { useId, useRef, useState } from "react";

const modelExtensions = new Set([".stl", ".3mf", ".step", ".stp", ".sc"]);
const acceptedExtensions = [
  ...modelExtensions,
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".txt",
  ".md",
].join(",");
const supportedExtensions = new Set(acceptedExtensions.split(","));

export type QueuedFile = { id: number; file: File; folder?: { root: string; path: string } };

type FolderFile = { relativePath: string; read: () => File | Promise<File> };

async function* droppedFolderFiles(
  directory: FileSystemDirectoryEntry,
  path = directory.name,
): AsyncGenerator<FolderFile> {
  const reader = directory.createReader();
  while (true) {
    // Browsers can return a directory in multiple batches.
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (!entries.length) return;
    for (const entry of entries) {
      const relativePath = `${path}/${entry.name}`;
      if (entry.isDirectory) {
        yield* droppedFolderFiles(entry as FileSystemDirectoryEntry, relativePath);
      } else if (entry.isFile) {
        yield {
          relativePath,
          read: () =>
            new Promise<File>((resolve, reject) =>
              (entry as FileSystemFileEntry).file(resolve, reject),
            ),
        };
      }
    }
  }
}

export function selectedFolderName(files: QueuedFile[]) {
  return files.find((entry) => entry.folder)?.folder?.root;
}

export function uploadBody(form: HTMLFormElement, files: QueuedFile[]) {
  const body = new FormData(form);
  const title = body.get("title");
  const root = selectedFolderName(files);
  if (root && typeof title === "string" && !title.trim()) {
    body.set("title", Array.from(root.trim()).slice(0, 160).join(""));
  }
  for (const { file, folder } of files) {
    if (folder) body.append("relative_path", folder.path);
    // Directory picks can send the whole path as the multipart filename by default.
    body.append("files", file, file.name);
  }
  return body;
}

export function UploadFilePicker({
  allowFolder = false,
  disabled,
  files,
  maxFiles,
  help,
  onChange,
  onError,
  onReadingFolderChange,
}: {
  allowFolder?: boolean;
  disabled: boolean;
  files: QueuedFile[];
  maxFiles: number;
  help: string;
  onChange: (files: QueuedFile[]) => void;
  onError: (message: string) => void;
  onReadingFolderChange?: (reading: boolean) => void;
}) {
  const inputId = useId();
  const helpId = `${inputId}-help`;
  const input = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [skippedFiles, setSkippedFiles] = useState(0);
  const canBrowseFolder = allowFolder && "webkitdirectory" in HTMLInputElement.prototype;
  const canDropFolder =
    allowFolder &&
    typeof DataTransferItem !== "undefined" &&
    "webkitGetAsEntry" in DataTransferItem.prototype;
  const selectedFolder = selectedFolderName(files);

  function addFiles(incoming: FileList) {
    if (disabled || !incoming.length) return;
    if (files.length + incoming.length > maxFiles) {
      onError(
        `No files added to the selection. Choose at most ${maxFiles} ${maxFiles === 1 ? "file" : "files"} per upload.`,
      );
      return;
    }
    onChange([...files, ...Array.from(incoming, (file) => ({ id: nextId.current++, file }))]);
  }

  async function chooseFolder(incoming: Iterable<FolderFile> | AsyncIterable<FolderFile>) {
    const entries: QueuedFile[] = [];
    let hasPart = false;
    let skipped = 0;
    onReadingFolderChange?.(true);
    try {
      for await (const { relativePath, read } of incoming) {
        const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
        const extension = name.match(/\.[^.]+$/)?.[0].toLowerCase() ?? "";
        if (!supportedExtensions.has(extension)) {
          skipped++;
          continue;
        }
        const separator = relativePath.indexOf("/");
        if (separator < 1 || !name) {
          throw new Error("Missing folder path");
        }
        if (entries.length === maxFiles) {
          onError(
            `The folder contains more than ${maxFiles} supported files. Choose a smaller folder.`,
          );
          return;
        }
        hasPart ||= modelExtensions.has(extension);
        entries.push({
          id: nextId.current++,
          file: await read(),
          folder: {
            root: relativePath.slice(0, separator),
            path: relativePath.slice(separator + 1),
          },
        });
      }
      if (!hasPart) {
        onError("Choose a folder with at least one STL, 3MF, STEP, STP, or SolidCraft (.sc) file.");
        return;
      }
      setSkippedFiles(skipped);
      onChange(entries);
    } catch {
      onError("Could not read the selected folder. Try browsing for individual files.");
    } finally {
      onReadingFolderChange?.(false);
    }
  }

  return (
    <>
      <label htmlFor={inputId}>3D files and attachments</label>
      <input
        ref={input}
        id={inputId}
        type="file"
        accept={acceptedExtensions}
        aria-describedby={helpId}
        multiple
        hidden
        disabled={disabled}
        onChange={(event) => {
          const field = event.currentTarget;
          if (field.files) addFiles(field.files);
          field.value = "";
        }}
      />
      {canBrowseFolder && (
        <input
          ref={folderInput}
          type="file"
          webkitdirectory=""
          hidden
          disabled={disabled}
          onChange={(event) => {
            const field = event.currentTarget;
            if (!disabled && field.files?.length) {
              void chooseFolder(
                Array.from(field.files, (file) => ({
                  relativePath: file.webkitRelativePath,
                  read: () => file,
                })),
              );
            }
            field.value = "";
          }}
        />
      )}
      <div
        className="file-dropzone"
        data-dragging={dragging && !disabled ? "" : undefined}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = disabled ? "none" : "copy";
          if (!disabled) setDragging(true);
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setDragging(false);
          }
        }}
        onDrop={(event) => {
          setDragging(false);
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (disabled) return;
          const items = Array.from(event.dataTransfer.items).filter((item) => item.kind === "file");
          const directory = items
            .map((item) => item.webkitGetAsEntry?.())
            .find((entry) => entry?.isDirectory);
          if (directory) {
            if (!allowFolder) {
              onError("Open the folder and drop the individual files here.");
            } else if (items.length !== 1) {
              onError("Drop one folder at a time without loose files.");
            } else {
              void chooseFolder(droppedFolderFiles(directory as FileSystemDirectoryEntry));
            }
            return;
          }
          addFiles(event.dataTransfer.files);
        }}
      >
        <p>{canDropFolder ? "Drag and drop files or a folder here" : "Drag and drop files here"}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button
            type="button"
            size="sm"
            icon={ArrowUpTrayIcon}
            aria-describedby={helpId}
            disabled={disabled}
            onClick={() => input.current?.click()}
          >
            Browse files
          </Button>
          {canBrowseFolder && (
            <Button
              type="button"
              size="sm"
              aria-describedby={helpId}
              disabled={disabled}
              onClick={() => folderInput.current?.click()}
            >
              Browse folder
            </Button>
          )}
        </div>
      </div>
      <p className="field-help" id={helpId}>
        {help} 128 MiB per file, 256 MiB per upload.
        {(canBrowseFolder || canDropFolder) &&
          " Choosing a folder replaces the selection and includes its subfolders."}
      </p>
      {selectedFolder && (
        <p className="field-help wrap-anywhere" role="status">
          Folder: {selectedFolder}
          {skippedFiles > 0 &&
            ` · ${skippedFiles} unsupported ${skippedFiles === 1 ? "file" : "files"} skipped`}
        </p>
      )}
      <p className="sr-only" role="status">
        {files.length ? `${files.length} selected ${files.length === 1 ? "file" : "files"}.` : ""}
      </p>
      {files.length > 0 && (
        <ul className="queued-files" aria-label="Selected files">
          {files.map(({ id, file, folder }) => {
            const label = folder?.path ?? file.name;
            return (
              <li key={id}>
                <span>{label}</span>
                <Button
                  type="button"
                  variant="subtle"
                  size="sm"
                  icon={XMarkIcon}
                  aria-label={`Remove ${label} from selection`}
                  disabled={disabled}
                  onClick={() => onChange(files.filter((entry) => entry.id !== id))}
                />
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
