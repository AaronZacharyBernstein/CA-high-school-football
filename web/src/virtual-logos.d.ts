// The logo manifest, generated at build time from cahsfb-logos/ by the
// logos plugin (scripts/logos.mjs): one entry per image, sorted by name.
declare module "virtual:logos" {
  export interface Logo {
    // The file name without its extension: "St. John Bosco".
    name: string;
    // The original file name: "St. John Bosco.png". Download and Share use it.
    file: string;
    // The file name's extension, lower case, without the dot: "png".
    ext: string;
    // The MIME type of the bytes (read from them, not the extension):
    // image/png, image/jpeg, image/webp or image/svg+xml.
    type: string;
    // The file's size in bytes.
    bytes: number;
    // Where the deployed copy is served, byte for byte the original:
    // "/logos/st-john-bosco.0123456789ab.png".
    url: string;
    // The ?logo= value that opens it: the name, or the file name when
    // another logo has exactly the same name.
    link: string;
  }
  const logos: Logo[];
  export default logos;
}
