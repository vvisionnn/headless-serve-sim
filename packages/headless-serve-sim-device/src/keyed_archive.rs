//! The NSKeyedArchiver subset the device's accessibility service speaks.

use plist::{Dictionary, Uid, Value};

/// Archives nest objects by reference; anything deeper than this is cut off
/// (and a reference cycle ends here instead of recursing forever).
const MAX_DEPTH: usize = 64;

/// A decoded archive object.
#[derive(Debug, Clone, PartialEq)]
pub enum Obj {
    Null,
    Bool(bool),
    Int(i128),
    Real(f64),
    Str(String),
    Data(Vec<u8>),
    Array(Vec<Obj>),
    Dict(Vec<(Obj, Obj)>),
    /// Any other archived class, with its encoded fields.
    Object {
        class: String,
        fields: Vec<(String, Obj)>,
    },
}

impl Obj {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Obj::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_int(&self) -> Option<i128> {
        match self {
            Obj::Int(i) => Some(*i),
            _ => None,
        }
    }

    pub fn as_data(&self) -> Option<&[u8]> {
        match self {
            Obj::Data(d) => Some(d),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[Obj]> {
        match self {
            Obj::Array(a) => Some(a),
            _ => None,
        }
    }

    /// An archived `NSValue` rect as `[x, y, width, height]`.
    pub fn as_rect(&self) -> Option<[f64; 4]> {
        let s = self.field("NS.rectval")?.as_str()?;
        let n = numbers(s);
        (n.len() == 4).then(|| [n[0], n[1], n[2], n[3]])
    }

    #[cfg(test)]
    pub fn class(&self) -> Option<&str> {
        match self {
            Obj::Object { class, .. } => Some(class),
            _ => None,
        }
    }

    pub fn field(&self, name: &str) -> Option<&Obj> {
        match self {
            Obj::Object { fields, .. } => fields.iter().find(|(k, _)| k == name).map(|(_, v)| v),
            _ => None,
        }
    }

    /// The value under an integer key of an archived dictionary.
    pub fn key(&self, key: i128) -> Option<&Obj> {
        self.entry(|k| k.as_int() == Some(key))
    }

    /// The value under a string key of an archived dictionary.
    pub fn string_key(&self, key: &str) -> Option<&Obj> {
        self.entry(|k| k.as_str() == Some(key))
    }

    fn entry(&self, matches: impl Fn(&Obj) -> bool) -> Option<&Obj> {
        match self {
            Obj::Dict(entries) => entries.iter().find(|(k, _)| matches(k)).map(|(_, v)| v),
            _ => None,
        }
    }
}

fn numbers(s: &str) -> Vec<f64> {
    s.split(['{', '}', ',']).filter_map(|p| p.trim().parse().ok()).collect()
}

pub fn decode(bytes: &[u8]) -> Result<Obj, String> {
    let root: Value = plist::from_bytes(bytes).map_err(|e| format!("not a plist: {e}"))?;
    let objects = root
        .as_dictionary()
        .and_then(|d| d.get("$objects"))
        .and_then(Value::as_array)
        .ok_or("not a keyed archive: no $objects")?;
    let top = root
        .as_dictionary()
        .and_then(|d| d.get("$top"))
        .and_then(Value::as_dictionary)
        .and_then(|t| t.get("root"))
        .ok_or("not a keyed archive: no root")?;
    Ok(resolve(objects, top, 0))
}

fn resolve(objects: &[Value], v: &Value, depth: usize) -> Obj {
    if depth > MAX_DEPTH {
        return Obj::Null;
    }
    let next = |v: &Value| resolve(objects, v, depth + 1);
    match v {
        Value::Uid(u) => match objects.get(u.get() as usize) {
            Some(o) => next(o),
            None => Obj::Null,
        },
        Value::String(s) if s == "$null" => Obj::Null,
        Value::String(s) => Obj::Str(s.clone()),
        Value::Boolean(b) => Obj::Bool(*b),
        Value::Integer(i) => Obj::Int(
            i.as_signed()
                .map(i128::from)
                .or(i.as_unsigned().map(i128::from))
                .unwrap_or(0),
        ),
        Value::Real(r) => Obj::Real(*r),
        Value::Data(d) => Obj::Data(d.clone()),
        Value::Array(a) => Obj::Array(a.iter().map(next).collect()),
        Value::Dictionary(d) => {
            let class = d
                .get("$class")
                .and_then(Value::as_uid)
                .and_then(|u| objects.get(u.get() as usize))
                .and_then(Value::as_dictionary)
                .and_then(|c| c.get("$classname"))
                .and_then(Value::as_string);
            let list = |key: &str| {
                d.get(key)
                    .and_then(Value::as_array)
                    .map(|a| a.iter().map(next).collect::<Vec<_>>())
            };
            match class {
                Some("NSDictionary" | "NSMutableDictionary") => {
                    let keys = list("NS.keys").unwrap_or_default();
                    let values = list("NS.objects").unwrap_or_default();
                    Obj::Dict(keys.into_iter().zip(values).collect())
                }
                Some("NSArray" | "NSMutableArray" | "NSSet" | "NSMutableSet" | "NSOrderedSet") => {
                    Obj::Array(list("NS.objects").unwrap_or_default())
                }
                Some("NSString" | "NSMutableString") => d.get("NS.string").map(next).unwrap_or(Obj::Null),
                Some("NSData" | "NSMutableData") => d.get("NS.data").map(next).unwrap_or(Obj::Null),
                Some(class) => Obj::Object {
                    class: class.to_string(),
                    fields: d
                        .iter()
                        .filter(|(k, _)| *k != "$class")
                        .map(|(k, v)| (k.clone(), next(v)))
                        .collect(),
                },
                None => Obj::Null,
            }
        }
        _ => Obj::Null,
    }
}

fn archive(objects: Vec<Value>) -> Vec<u8> {
    let mut top = Dictionary::new();
    top.insert("root".into(), Value::Uid(Uid::new(1)));
    let mut root = Dictionary::new();
    root.insert("$version".into(), Value::Integer(100000.into()));
    root.insert("$archiver".into(), "NSKeyedArchiver".into());
    root.insert("$top".into(), Value::Dictionary(top));
    let mut all = vec![Value::String("$null".into())];
    all.extend(objects);
    root.insert("$objects".into(), Value::Array(all));
    let mut out = Vec::new();
    plist::to_writer_binary(&mut out, &Value::Dictionary(root)).expect("in-memory plist write");
    out
}

pub fn encode_str(s: &str) -> Vec<u8> {
    archive(vec![s.into()])
}

pub fn encode_bool(b: bool) -> Vec<u8> {
    archive(vec![Value::Boolean(b)])
}

/// An `NSDictionary` of string keys to integers.
pub fn encode_int_dict(entries: &[(&str, i64)]) -> Vec<u8> {
    let n = entries.len() as u64;
    // objects: 1 dictionary, 2 its class, then the keys, then the values.
    let keys = (0..n).map(|i| Value::Uid(Uid::new(3 + i))).collect();
    let values = (0..n).map(|i| Value::Uid(Uid::new(3 + n + i))).collect();
    let mut dict = Dictionary::new();
    dict.insert("NS.keys".into(), Value::Array(keys));
    dict.insert("NS.objects".into(), Value::Array(values));
    dict.insert("$class".into(), Value::Uid(Uid::new(2)));
    let mut class = Dictionary::new();
    class.insert("$classname".into(), "NSDictionary".into());
    class.insert(
        "$classes".into(),
        Value::Array(vec!["NSDictionary".into(), "NSObject".into()]),
    );
    let mut objects = vec![Value::Dictionary(dict), Value::Dictionary(class)];
    objects.extend(entries.iter().map(|(k, _)| Value::String(k.to_string())));
    objects.extend(entries.iter().map(|(_, v)| Value::Integer((*v).into())));
    archive(objects)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uid(i: u64) -> Value {
        Value::Uid(Uid::new(i))
    }

    fn class(name: &str) -> Value {
        let mut c = Dictionary::new();
        c.insert("$classname".into(), name.into());
        c.insert("$classes".into(), Value::Array(vec![name.into(), "NSObject".into()]));
        Value::Dictionary(c)
    }

    fn object(fields: Vec<(&str, Value)>) -> Value {
        Value::Dictionary(fields.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
    }

    #[test]
    fn decodes_a_dictionary_with_integer_keys_and_nested_values() {
        // {33: "Family", 21: NSValue(rect), 9: [obj]} as the device sends element attributes.
        let bytes = archive(vec![
            object(vec![
                ("NS.keys", Value::Array(vec![uid(2), uid(3), uid(4)])),
                ("NS.objects", Value::Array(vec![uid(5), uid(6), uid(8)])),
                ("$class", uid(11)),
            ]),
            Value::Integer(33.into()),
            Value::Integer(21.into()),
            Value::Integer(9.into()),
            "Family".into(),
            object(vec![
                ("NS.rectval", uid(7)),
                ("NS.special", Value::Integer(3.into())),
                ("$class", uid(12)),
            ]),
            "{{16, 222}, {368, 55}}".into(),
            object(vec![("NS.objects", Value::Array(vec![uid(9)])), ("$class", uid(13))]),
            object(vec![
                ("pid", Value::Integer(1634.into())),
                ("objectID", uid(10)),
                ("$class", uid(14)),
            ]),
            Value::Integer(14464934324164546623u64.into()),
            class("NSDictionary"),
            class("NSValue"),
            class("NSArray"),
            class("AXPTranslationObject"),
        ]);

        let obj = decode(&bytes).unwrap();

        assert_eq!(obj.key(33).and_then(Obj::as_str), Some("Family"));
        assert_eq!(obj.key(21).and_then(Obj::as_rect), Some([16.0, 222.0, 368.0, 55.0]));
        let child = &obj.key(9).and_then(Obj::as_array).unwrap()[0];
        assert_eq!(child.class(), Some("AXPTranslationObject"));
        assert_eq!(child.field("pid").and_then(Obj::as_int), Some(1634));
        assert_eq!(
            child.field("objectID").and_then(Obj::as_int),
            Some(14464934324164546623)
        );
    }

    #[test]
    fn decodes_nested_archives_inside_data() {
        let inner = archive(vec!["hello".into()]);
        let outer = archive(vec![
            object(vec![("NS.data", Value::Data(inner.clone())), ("$class", uid(2))]),
            class("NSMutableData"),
        ]);
        assert_eq!(decode(&outer).unwrap().as_data(), Some(inner.as_slice()));
    }

    #[test]
    fn rejects_bytes_that_are_not_an_archive() {
        assert!(decode(b"not a plist").is_err());
    }

    #[test]
    fn a_self_referencing_archive_does_not_recurse_forever() {
        let bytes = archive(vec![
            object(vec![("NS.objects", Value::Array(vec![uid(1)])), ("$class", uid(2))]),
            class("NSArray"),
        ]);
        assert!(decode(&bytes).is_ok());
    }

    #[test]
    fn encoded_values_decode_back() {
        assert_eq!(
            decode(&encode_str("clientNeedsAccessibility:")).unwrap().as_str(),
            Some("clientNeedsAccessibility:")
        );
        assert_eq!(decode(&encode_bool(true)).unwrap(), Obj::Bool(true));
        let caps = decode(&encode_int_dict(&[("com.apple.private.DTXConnection", 1)])).unwrap();
        assert_eq!(
            caps.string_key("com.apple.private.DTXConnection").and_then(Obj::as_int),
            Some(1)
        );
    }
}
