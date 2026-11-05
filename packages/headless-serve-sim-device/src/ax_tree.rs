//! The device's accessibility tree, kept current from the tree dumps its
//! accessibility service pushes. A dump that includes the app element
//! replaces the element list; a partial dump refreshes just the elements it
//! carries. Rendered in the simulator helper's `/ax` node shape.

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use crate::{
    geometry::{Rotation, rect_to_interface},
    keyed_archive::Obj,
};

/// Request types the device tags each dump entry with.
const FRONTMOST_APP: i128 = 4;
const ELEMENT_ATTRIBUTES: i128 = 5;
/// Element attribute keys.
const KEY_FRAME: i128 = 21;
const KEY_IDENTIFIER: i128 = 25;
const KEY_LABEL: i128 = 33;
const KEY_VALUE: i128 = 53;
const KEY_CHILDREN: i128 = 9;
const KEY_KIND: i128 = 61;
const KEY_TRAITS: i128 = 78;
const KIND_APPLICATION: i128 = 1;
/// Deeper than any real interface; stops a malformed cycle.
const MAX_DEPTH: usize = 64;

#[derive(Debug, Default, Clone)]
struct Node {
    kind: Option<i128>,
    label: Option<String>,
    identifier: Option<String>,
    value: Option<String>,
    traits: Vec<String>,
    frame: [f64; 4],
    children: Vec<i128>,
}

fn object_id(o: &Obj) -> Option<i128> {
    o.field("objectID")?.as_int()
}

fn text(o: Option<&Obj>) -> Option<String> {
    match o? {
        Obj::Str(s) if !s.is_empty() => Some(s.clone()),
        Obj::Int(i) => Some(i.to_string()),
        Obj::Real(r) => Some(r.to_string()),
        _ => None,
    }
}

impl Node {
    fn from_attributes(a: &Obj) -> Self {
        let list = |k| a.key(k).and_then(Obj::as_array).unwrap_or_default();
        Node {
            kind: a.key(KEY_KIND).and_then(Obj::as_int),
            label: text(a.key(KEY_LABEL)),
            identifier: text(a.key(KEY_IDENTIFIER)),
            value: text(a.key(KEY_VALUE)),
            traits: list(KEY_TRAITS)
                .iter()
                .filter_map(|t| t.as_str().map(str::to_string))
                .collect(),
            frame: a.key(KEY_FRAME).and_then(Obj::as_rect).unwrap_or_default(),
            children: list(KEY_CHILDREN).iter().filter_map(object_id).collect(),
        }
    }

    fn has(&self, name: &str) -> bool {
        self.traits.iter().any(|t| t == name)
    }

    /// The simulator helper's type names (macOS roles without the AX prefix).
    fn type_name(&self) -> &'static str {
        if self.kind == Some(KIND_APPLICATION) {
            return "Application";
        }
        const BY_TRAIT: [(&str, &str); 10] = [
            ("Toggle", "Switch"),
            ("Search Field", "SearchField"),
            ("Keyboard Key", "Key"),
            ("Link", "Link"),
            ("Adjustable", "Slider"),
            ("Button", "Button"),
            ("Image", "Image"),
            ("Header", "Heading"),
            ("Tab", "Tab"),
            ("Static Text", "StaticText"),
        ];
        BY_TRAIT
            .iter()
            .find(|(t, _)| self.has(t))
            .map(|(_, name)| *name)
            .unwrap_or("Group")
    }
}

#[derive(Default)]
pub struct Tree {
    root: Option<i128>,
    /// The frontmost app's process.
    pid: Option<i128>,
    nodes: HashMap<i128, Node>,
}

impl Tree {
    /// Fold one pushed dump (an archived `AXPTranslatorResponse`) into the tree.
    pub fn merge(&mut self, push: &Obj) {
        let Some(entries) = push
            .field("resultData")
            .and_then(|r| r.string_key("treeDump"))
            .and_then(Obj::as_array)
        else {
            return;
        };
        let mut relisted = false;
        for e in entries {
            let result = e.field("resultData");
            match e.field("associatedRequestType").and_then(Obj::as_int) {
                Some(FRONTMOST_APP) => {
                    if let Some(id) = result.and_then(object_id) {
                        relisted |= self.root != Some(id);
                        self.root = Some(id);
                        self.pid = result.and_then(|r| r.field("pid")).and_then(Obj::as_int);
                    }
                }
                Some(ELEMENT_ATTRIBUTES) => {
                    let (Some(id), Some(attrs)) = (e.field("associatedTranslationObject").and_then(object_id), result)
                    else {
                        continue;
                    };
                    relisted |= self.root == Some(id);
                    self.nodes.insert(id, Node::from_attributes(attrs));
                }
                _ => {}
            }
        }
        if relisted {
            self.prune();
        }
    }

    /// Forget elements the app element no longer reaches.
    fn prune(&mut self) {
        let mut keep = HashSet::new();
        let mut stack: Vec<i128> = self.root.into_iter().collect();
        while let Some(id) = stack.pop() {
            if keep.insert(id)
                && let Some(n) = self.nodes.get(&id)
            {
                stack.extend(&n.children);
            }
        }
        self.nodes.retain(|id, _| keep.contains(id));
    }

    /// The device first pushes a sparse dump (labels and frames), then the
    /// full one that gives every element its kind.
    pub fn complete(&self) -> bool {
        let Some(root) = self.root else { return false };
        let mut seen = HashSet::new();
        let mut stack = vec![root];
        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            match self.nodes.get(&id) {
                Some(n) if n.kind.is_some() => stack.extend(&n.children),
                _ => return false,
            }
        }
        true
    }

    pub fn renderable(&self) -> bool {
        self.root.is_some_and(|r| self.nodes.contains_key(&r))
    }

    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    /// The tree as the simulator helper's `/ax` array of root nodes. The
    /// device gives the app's frame in interface points but its elements'
    /// in digitizer points; `turn` (the interface's from the digitizer)
    /// brings them into the interface, like the simulator's.
    pub fn render(&self, turn: Rotation) -> Option<Vec<Value>> {
        let root = self.root?;
        let [_, _, w, h] = self.nodes.get(&root)?.frame;
        let mut seen = HashSet::new();
        let place = |frame| rect_to_interface(frame, turn, (w, h));
        let mut app = self.render_node(root, 0, &mut seen, &place)?;
        let [x, y, width, height] = self.nodes[&root].frame;
        app["frame"] = json!({"x": x, "y": y, "width": width, "height": height});
        app["pid"] = json!(self.pid);
        Some(vec![app])
    }

    fn render_node(
        &self,
        id: i128,
        depth: usize,
        seen: &mut HashSet<i128>,
        place: &dyn Fn([f64; 4]) -> [f64; 4],
    ) -> Option<Value> {
        if depth > MAX_DEPTH || !seen.insert(id) {
            return None;
        }
        let n = self.nodes.get(&id)?;
        let children: Vec<Value> = n
            .children
            .iter()
            .filter_map(|&c| self.render_node(c, depth + 1, seen, place))
            .collect();
        let [x, y, width, height] = place(n.frame);
        Some(json!({
            "AXUniqueId": n.identifier,
            "AXLabel": n.label,
            "AXValue": n.value,
            "enabled": !n.has("Not Enabled"),
            "frame": {"x": x, "y": y, "width": width, "height": height},
            "role_description": n.traits.join(", "),
            "type": n.type_name(),
            "children": children,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyed_archive::Obj;
    use serde_json::json;

    const APP: i128 = 14464934324164546623;

    fn translation(id: i128) -> Obj {
        Obj::Object {
            class: "AXPTranslationObject".into(),
            fields: vec![("objectID".into(), Obj::Int(id)), ("pid".into(), Obj::Int(1634))],
        }
    }

    fn rect(x: f64, y: f64, w: f64, h: f64) -> Obj {
        Obj::Object {
            class: "NSValue".into(),
            fields: vec![("NS.rectval".into(), Obj::Str(format!("{{{{{x}, {y}}}, {{{w}, {h}}}}}")))],
        }
    }

    fn response(request_type: i128, associated: Option<i128>, result: Obj) -> Obj {
        Obj::Object {
            class: "AXPTranslatorResponse".into(),
            fields: vec![
                ("associatedRequestType".into(), Obj::Int(request_type)),
                (
                    "associatedTranslationObject".into(),
                    associated.map(translation).unwrap_or(Obj::Null),
                ),
                ("resultData".into(), result),
            ],
        }
    }

    fn attrs(entries: Vec<(i128, Obj)>) -> Obj {
        Obj::Dict(entries.into_iter().map(|(k, v)| (Obj::Int(k), v)).collect())
    }

    fn traits(names: &[&str]) -> Obj {
        Obj::Array(names.iter().map(|n| Obj::Str(n.to_string())).collect())
    }

    fn push(responses: Vec<Obj>) -> Obj {
        response(
            11,
            None,
            Obj::Dict(vec![(Obj::Str("treeDump".into()), Obj::Array(responses))]),
        )
    }

    fn app(children: &[i128]) -> Obj {
        response(
            5,
            Some(APP),
            attrs(vec![
                (61, Obj::Int(1)),
                (33, Obj::Str("Settings".into())),
                (21, rect(0.0, 0.0, 970.0, 1389.0)),
                (9, Obj::Array(children.iter().map(|&c| translation(c)).collect())),
            ]),
        )
    }

    fn button(id: i128, label: &str, y: f64) -> Obj {
        response(
            5,
            Some(id),
            attrs(vec![
                (61, Obj::Int(9)),
                (33, Obj::Str(label.into())),
                (25, Obj::Str(format!("com.example.{id}"))),
                (21, rect(16.0, y, 368.0, 52.0)),
                (78, traits(&["Button", "Static Text"])),
            ]),
        )
    }

    fn full_dump() -> Obj {
        push(vec![
            response(4, None, translation(APP)),
            app(&[1, 2]),
            button(1, "General", 653.0),
            button(2, "Camera", 861.0),
        ])
    }

    #[test]
    fn renders_a_full_dump_as_an_application_with_its_elements() {
        let mut tree = Tree::default();
        tree.merge(&full_dump());

        let out = tree.render(Rotation::R0).unwrap();
        assert_eq!(out[0]["type"], "Application");
        assert_eq!(out[0]["pid"], 1634, "the app's process, to tell which app is in front");
        assert_eq!(
            out[0]["frame"],
            json!({"x": 0.0, "y": 0.0, "width": 970.0, "height": 1389.0})
        );
        let general = &out[0]["children"][0];
        assert_eq!(general["AXLabel"], "General");
        assert_eq!(general["AXUniqueId"], "com.example.1");
        assert_eq!(general["type"], "Button");
        assert_eq!(general["enabled"], true);
        assert_eq!(
            general["frame"],
            json!({"x": 16.0, "y": 653.0, "width": 368.0, "height": 52.0})
        );
        assert_eq!(out[0]["children"][1]["AXLabel"], "Camera");
    }

    #[test]
    fn element_frames_are_turned_from_the_digitizer_to_the_interface() {
        // Turned upside down, the app's frame is already in interface space; its elements are not.
        let mut tree = Tree::default();
        tree.merge(&full_dump());
        let out = tree.render(Rotation::R180).unwrap();
        assert_eq!(
            out[0]["frame"],
            json!({"x": 0.0, "y": 0.0, "width": 970.0, "height": 1389.0})
        );
        assert_eq!(
            out[0]["children"][0]["frame"],
            json!({"x": 586.0, "y": 684.0, "width": 368.0, "height": 52.0})
        );
    }

    #[test]
    fn a_partial_dump_updates_only_the_elements_it_carries() {
        let mut tree = Tree::default();
        tree.merge(&full_dump());
        tree.merge(&push(vec![button(2, "Camera, On", 861.0)]));

        let out = tree.render(Rotation::R0).unwrap();
        assert_eq!(out[0]["children"][0]["AXLabel"], "General");
        assert_eq!(out[0]["children"][1]["AXLabel"], "Camera, On");
    }

    #[test]
    fn a_new_app_element_list_drops_elements_no_longer_on_screen() {
        let mut tree = Tree::default();
        tree.merge(&full_dump());
        tree.merge(&push(vec![app(&[3]), button(3, "Display & Brightness", 965.0)]));

        let out = tree.render(Rotation::R0).unwrap();
        let labels: Vec<_> = out[0]["children"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["AXLabel"].clone())
            .collect();
        assert_eq!(labels, vec![json!("Display & Brightness")]);
        assert_eq!(tree.len(), 2, "unreachable elements are pruned");
    }

    #[test]
    fn a_dump_without_the_app_element_s_attributes_is_incomplete() {
        let mut tree = Tree::default();
        let sparse_app = response(5, Some(APP), attrs(vec![(9, Obj::Array(vec![translation(1)]))]));
        tree.merge(&push(vec![
            response(4, None, translation(APP)),
            sparse_app,
            button(1, "General", 653.0),
        ]));
        assert!(!tree.complete());
        tree.merge(&full_dump());
        assert!(tree.complete());
    }

    #[test]
    fn a_typed_app_with_untyped_elements_is_incomplete() {
        let mut tree = Tree::default();
        let sparse_button = response(5, Some(1), attrs(vec![(33, Obj::Str("General".into()))]));
        tree.merge(&push(vec![
            response(4, None, translation(APP)),
            app(&[1]),
            sparse_button,
        ]));
        assert!(!tree.complete());
    }

    #[test]
    fn nothing_renders_before_the_first_dump() {
        assert!(Tree::default().render(Rotation::R0).is_none());
    }

    #[test]
    fn types_and_state_come_from_the_trait_list() {
        let mut tree = Tree::default();
        let toggle = response(
            5,
            Some(4),
            attrs(vec![
                (61, Obj::Int(40)),
                (33, Obj::Str("Airplane Mode".into())),
                (53, Obj::Str("0".into())),
                (78, traits(&["Button", "Static Text", "Toggle", "Not Enabled"])),
            ]),
        );
        tree.merge(&push(vec![response(4, None, translation(APP)), app(&[4]), toggle]));

        let el = &tree.render(Rotation::R0).unwrap()[0]["children"][0];
        assert_eq!(el["type"], "Switch");
        assert_eq!(el["AXValue"], "0");
        assert_eq!(el["enabled"], false);
        assert_eq!(el["role_description"], "Button, Static Text, Toggle, Not Enabled");
    }
}
