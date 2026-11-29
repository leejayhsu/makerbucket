use super::{MAX_TRIANGLES, RenderResult, Triangle};
use glam::{DAffine3, DMat3, DVec3};
use roxmltree::{Document, Node};
use std::{borrow::Cow, collections::HashMap, fs::File, io::Read};
use zip::ZipArchive;

const MAX_XML_BYTES: u64 = 48 * 1024 * 1024;
const MAX_OBJECTS: usize = 2048;
const PRODUCTION_NS: &str = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";

pub fn read(file: File) -> RenderResult<Vec<Triangle>> {
    let mut zip = ZipArchive::new(file)?;
    if zip.len() > 512 {
        return Err("3MF exceeds the archive entry limit".into());
    }
    let relationships = read_xml(&mut zip, "_rels/.rels", 1024 * 1024)?;
    let relationships = Document::parse(&relationships)?;
    let target = relationships
        .root_element()
        .children()
        .find(|node| {
            node.has_tag_name("Relationship")
                && node
                    .attribute("Type")
                    .is_some_and(|kind| kind.ends_with("/3dmodel"))
                && node.attribute("TargetMode") != Some("External")
        })
        .and_then(|node| node.attribute("Target"))
        .ok_or("3MF is missing its model relationship")?;
    let name = part_name(target)?;
    let part_names: Vec<_> = zip
        .file_names()
        .filter_map(Result::ok)
        .filter(|part| *part != name && part.to_ascii_lowercase().ends_with(".model"))
        .map(Cow::into_owned)
        .collect();
    let main_model = read_xml(&mut zip, &name, MAX_XML_BYTES)?;
    let mut remaining = MAX_XML_BYTES - main_model.len() as u64;
    let mut extra_models = Vec::new();
    for part in part_names {
        let xml = read_xml(&mut zip, &part, remaining)?;
        remaining -= xml.len() as u64;
        extra_models.push((part, xml));
    }
    let main_model = Document::parse(&main_model)?;
    let extra_documents: Vec<_> = extra_models
        .iter()
        .map(|(_, xml)| Document::parse(xml))
        .collect::<Result<_, _>>()?;
    let root = main_model.root_element();
    let mut mesh = Mesh {
        parts: HashMap::from([(name.as_ref(), objects(root)?)]),
        triangles: Vec::new(),
        remaining_objects: MAX_OBJECTS,
    };
    for ((part, _), document) in extra_models.iter().zip(&extra_documents) {
        mesh.parts.insert(part, objects(document.root_element())?);
    }
    for item in child(root, "build")?
        .children()
        .filter(|node| node.has_tag_name("item"))
    {
        mesh.add(item, &name, DAffine3::IDENTITY, 0)?;
    }
    Ok(mesh.triangles)
}

fn objects<'a, 'input>(root: Node<'a, 'input>) -> RenderResult<HashMap<usize, Node<'a, 'input>>> {
    let mut objects = HashMap::new();
    for object in child(root, "resources")?
        .children()
        .filter(|node| node.has_tag_name("object"))
    {
        if objects.insert(number(object, "id")?, object).is_some() {
            return Err("3MF contains duplicate object IDs".into());
        }
    }
    Ok(objects)
}

fn part_name(target: &str) -> RenderResult<Cow<'_, str>> {
    Ok(percent_encoding::percent_decode_str(target.trim_start_matches('/')).decode_utf8()?)
}

fn read_xml(zip: &mut ZipArchive<File>, name: &str, max: u64) -> RenderResult<String> {
    let file = zip.by_name(name)?;
    let mut xml = String::new();
    file.take(max + 1).read_to_string(&mut xml)?;
    if xml.len() as u64 > max {
        return Err("3MF exceeds the decompressed size limit".into());
    }
    Ok(xml)
}

struct Mesh<'a, 'input> {
    parts: HashMap<&'a str, HashMap<usize, Node<'a, 'input>>>,
    triangles: Vec<Triangle>,
    remaining_objects: usize,
}

impl Mesh<'_, '_> {
    fn add(
        &mut self,
        instance: Node<'_, '_>,
        part: &str,
        parent: DAffine3,
        depth: usize,
    ) -> RenderResult<()> {
        if depth >= 32 || self.remaining_objects == 0 {
            return Err("3MF exceeds the object limit".into());
        }
        let part = instance
            .attribute((PRODUCTION_NS, "path"))
            .map(part_name)
            .transpose()?
            .unwrap_or(Cow::Borrowed(part));
        self.remaining_objects -= 1;
        let transform = parent * transform(instance)?;
        let object_id = number(instance, "objectid")?;
        let object = *self
            .parts
            .get(part.as_ref())
            .and_then(|objects| objects.get(&object_id))
            .ok_or("Missing 3MF object")?;
        if let Some(components) = object
            .children()
            .find(|node| node.has_tag_name("components"))
        {
            for component in components
                .children()
                .filter(|node| node.has_tag_name("component"))
            {
                self.add(component, &part, transform, depth + 1)?;
            }
            return Ok(());
        }
        let mesh = child(object, "mesh")?;
        let mut vertices = Vec::new();
        for vertex in child(mesh, "vertices")?
            .children()
            .filter(|node| node.has_tag_name("vertex"))
        {
            if vertices.len() >= MAX_TRIANGLES * 3 {
                return Err("3MF exceeds the vertex limit".into());
            }
            vertices.push(transform.transform_point3(DVec3::new(
                number(vertex, "x")?,
                number(vertex, "y")?,
                number(vertex, "z")?,
            )));
        }
        for face in child(mesh, "triangles")?
            .children()
            .filter(|node| node.has_tag_name("triangle"))
        {
            if self.triangles.len() >= MAX_TRIANGLES {
                return Err("3MF exceeds the triangle limit".into());
            }
            let vertex = |attribute| -> RenderResult<DVec3> {
                vertices
                    .get(number::<usize>(face, attribute)?)
                    .copied()
                    .ok_or("Invalid 3MF vertex index".into())
            };
            self.triangles
                .push([vertex("v1")?, vertex("v2")?, vertex("v3")?]);
        }
        Ok(())
    }
}

fn child<'a, 'input>(node: Node<'a, 'input>, name: &str) -> RenderResult<Node<'a, 'input>> {
    node.children()
        .find(|node| node.has_tag_name(name))
        .ok_or("Missing 3MF element".into())
}

fn number<T: std::str::FromStr>(node: Node<'_, '_>, name: &str) -> RenderResult<T>
where
    T::Err: std::error::Error + 'static,
{
    Ok(node
        .attribute(name)
        .ok_or("Missing 3MF attribute")?
        .parse()?)
}

fn transform(node: Node<'_, '_>) -> RenderResult<DAffine3> {
    let Some(value) = node.attribute("transform") else {
        return Ok(DAffine3::IDENTITY);
    };
    let values = value
        .split_ascii_whitespace()
        .take(13)
        .map(str::parse)
        .collect::<Result<Vec<f64>, _>>()?;
    let values: &[f64; 12] = values.as_slice().try_into()?;
    Ok(DAffine3::from_mat3_translation(
        DMat3::from_cols_array(values[..9].try_into()?),
        DVec3::from_slice(&values[9..]),
    ))
}
