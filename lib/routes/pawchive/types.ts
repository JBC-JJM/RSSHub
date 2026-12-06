export interface PawchivePost {
    id: string;
    user: string;
    service: string;
    title: string;
    content: string;
    shared_file: boolean;
    added: string;
    published: string;
    edited: string;
    file: PawchiveFile | Record<string, never>;
    attachments: PawchiveFile[];
    origin?: string;
    preview_state?: string;
    has_full?: boolean;
}

export interface PawchiveFile {
    name: string;
    path: string;
    /** Present when the archive serves the file from a numbered media host. */
    server?: string;
    /**
     * The archive withholds the direct link and hands out a signed `temp_url` instead. That URL
     * is re-minted per request and expires, so it cannot be embedded in a feed item.
     */
    preview_only?: boolean;
    temp_url?: string;
    temp_expires?: string;
    /** The archive knows of the file but has not imported it, so it has no path at all. */
    deferred?: boolean;
}
