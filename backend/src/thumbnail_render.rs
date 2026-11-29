mod three_mf;

use glam::DVec3;
use std::{
    error::Error,
    fs::File,
    io::{self, BufReader, Read, Seek},
    path::Path,
};

type RenderResult<T> = Result<T, Box<dyn Error>>;
type Triangle = [DVec3; 3];
const MAX_BYTES: u64 = 24 * 1024 * 1024;
const MAX_TRIANGLES: usize = 500_000;
const WIDTH: usize = 240;
const HEIGHT: usize = 160;

pub fn write(format: &str, source: &Path) -> RenderResult<()> {
    // STEP tessellation and ZIP/XML parsing run in a short-lived child so even
    // a parser crash or excessive allocation cannot bring down the API.
    #[cfg(target_os = "linux")]
    rlimit::Resource::AS.set(384 * 1024 * 1024, 384 * 1024 * 1024)?;

    let file = File::open(source)?;
    let size = file.metadata()?.len();
    if size > MAX_BYTES {
        return Err("Model exceeds the thumbnail size limit".into());
    }
    let triangles = match format {
        "stl" => read_stl(BufReader::new(file), size)?,
        "3mf" => three_mf::read(file)?,
        "step" => read_step(file)?,
        _ => return Err("Unsupported thumbnail format".into()),
    };
    let pixels = rasterize(triangles)?;
    let mut encoder = png::Encoder::new(io::stdout().lock(), WIDTH as u32, HEIGHT as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&pixels)?;
    writer.finish()?;
    Ok(())
}

fn read_stl(mut reader: BufReader<File>, size: u64) -> RenderResult<Vec<Triangle>> {
    let mut header = [0; 84];
    if reader.read_exact(&mut header).is_ok() {
        let count = u32::from_le_bytes(header[80..].try_into()?) as usize;
        // A binary STL header may also begin with "solid".
        if size == 84 + count as u64 * 50 {
            if count > MAX_TRIANGLES {
                return Err("STL exceeds the triangle limit".into());
            }
            let mut triangles = Vec::with_capacity(count);
            let mut face = [0; 50];
            for _ in 0..count {
                reader.read_exact(&mut face)?;
                let coordinate = |offset| {
                    f64::from(f32::from_le_bytes(
                        face[offset..offset + 4].try_into().unwrap(),
                    ))
                };
                triangles.push([12, 24, 36].map(|offset| {
                    DVec3::new(
                        coordinate(offset),
                        coordinate(offset + 4),
                        coordinate(offset + 8),
                    )
                }));
            }
            return Ok(triangles);
        }
    }
    reader.rewind()?;
    let mut triangles = Vec::new();
    for face in stl_io::create_stl_reader(&mut reader)? {
        if triangles.len() >= MAX_TRIANGLES {
            return Err("STL exceeds the triangle limit".into());
        }
        triangles.push(
            face?
                .vertices
                .map(|vertex| DVec3::from_array(vertex.0.map(f64::from))),
        );
    }
    Ok(triangles)
}

fn read_step(file: File) -> RenderResult<Vec<Triangle>> {
    let mut input = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut input)?;
    if input.len() as u64 > MAX_BYTES {
        return Err("STEP exceeds the thumbnail size limit".into());
    }
    let input = input.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&input);
    let mesh = stepmesh::read_step(
        input.trim_ascii_start(),
        &stepmesh::Options {
            linear_deflection: 0.05,
            max_triangles: Some(MAX_TRIANGLES),
            ..Default::default()
        },
    )?;
    Ok(mesh
        .solids
        .into_iter()
        .flat_map(|solid| {
            solid.triangles.into_iter().map(move |indices| {
                indices.map(|index| DVec3::from_array(solid.positions[index as usize]))
            })
        })
        .collect())
}

fn rasterize(mut triangles: Vec<Triangle>) -> RenderResult<Vec<u8>> {
    triangles.retain(|triangle| triangle.iter().all(|v| v.is_finite()));
    let (min, max) = triangles.iter().flatten().fold(
        (DVec3::splat(f64::INFINITY), DVec3::splat(f64::NEG_INFINITY)),
        |(min, max), &vertex| (min.min(vertex), max.max(vertex)),
    );
    let extent = (max - min).max_element();
    if !extent.is_finite() || extent <= 0.0 {
        return Err("Invalid model bounds".into());
    }
    let center = min * 0.5 + max * 0.5;
    let view = DVec3::new(1.0, -1.5, 1.0).normalize();
    let right = DVec3::Z.cross(view).normalize();
    let up = view.cross(right);
    let light = DVec3::new(2.0, -3.0, 4.0).normalize();
    for vertex in triangles.iter_mut().flatten() {
        *vertex = (*vertex - center) / extent;
    }
    let bounds = triangles
        .iter()
        .flatten()
        .fold(DVec3::ZERO, |bounds, vertex| {
            bounds.max(DVec3::new(
                right.dot(*vertex).abs(),
                up.dot(*vertex).abs(),
                0.0,
            ))
        });
    let scale = (WIDTH as f64 * 0.42 / bounds.x).min(HEIGHT as f64 * 0.42 / bounds.y);
    let project = |vertex: DVec3| {
        DVec3::new(
            WIDTH as f64 / 2.0 + scale * right.dot(vertex),
            HEIGHT as f64 / 2.0 - scale * up.dot(vertex),
            view.dot(vertex),
        )
    };
    let mut pixels = vec![0; WIDTH * HEIGHT * 4];
    let mut depth = vec![f64::NEG_INFINITY; WIDTH * HEIGHT];
    let mut painted = false;
    for triangle in triangles {
        let [a, b, c] = triangle;
        let normal = (b - a).cross(c - a).normalize_or_zero();
        let facing = if normal.dot(view) < 0.0 {
            -normal
        } else {
            normal
        };
        let brightness = 0.48 + 0.52 * facing.dot(light).max(0.0);
        let color = [58.0, 175.0, 164.0].map(|channel| (channel * brightness) as u8);
        let [a, b, c] = triangle.map(project);
        let area = edge(a, b, c.x, c.y);
        if area.abs() < 1e-10 {
            continue;
        }
        let min = a.min(b).min(c).floor();
        let max = a.max(b).max(c).ceil();
        for y in min.y as usize..(max.y as usize).min(HEIGHT) {
            for x in min.x as usize..(max.x as usize).min(WIDTH) {
                let (px, py) = (x as f64 + 0.5, y as f64 + 0.5);
                let weights = [edge(b, c, px, py), edge(c, a, px, py), edge(a, b, px, py)]
                    .map(|weight| weight / area);
                if weights.iter().any(|&weight| weight < 0.0) {
                    continue;
                }
                let z = weights[0] * a.z + weights[1] * b.z + weights[2] * c.z;
                let index = y * WIDTH + x;
                if z > depth[index] {
                    depth[index] = z;
                    pixels[index * 4..][..4].copy_from_slice(&[color[0], color[1], color[2], 255]);
                    painted = true;
                }
            }
        }
    }
    if !painted {
        return Err("Model has no visible triangles".into());
    }
    Ok(pixels)
}

fn edge(a: DVec3, b: DVec3, x: f64, y: f64) -> f64 {
    (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x)
}
