/** One post as returned by `/posts.json`. */
export interface DanbooruPost {
    id: number;
    created_at: string;
    rating: string;
    score: number;
    fav_count: number;
    file_ext: string;
    file_size: number;
    image_width: number;
    image_height: number;
    tag_string: string;
    tag_string_artist: string;
    tag_string_character: string;
    tag_string_copyright: string;
    source: string;
    is_deleted: boolean;
    is_banned: boolean;
    is_flagged: boolean;
    has_large: boolean;
    /**
     * Absent, together with the other URL fields, on posts the site will not serve anonymously.
     * Roughly one in seven posts is affected and the per-post endpoint does not recover it.
     */
    file_url?: string;
    large_file_url?: string;
    preview_file_url?: string;
    media_asset?: {
        status?: string;
        duration?: number | null;
        file_key?: string;
        image_width?: number;
        image_height?: number;
    };
}
