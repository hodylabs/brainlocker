//! Project credits for the native About dialog and in-app About section.
//! Human contributors from git history; bots and automated agents are excluded.

use crate::i18n::{self, Key, Locale};

pub struct Person {
    pub name: &'static str,
    pub github: Option<&'static str>,
}

/// Who makes Brain Locker. The wording matches the dashboard's About (public/credits.js).
pub const MAKER: &str = "HodyLabs";

/// Original author of Second Brain, the project Brain Locker was developed from.
pub const CREATOR: Person = Person {
    name: "Rahil Pirani",
    github: Some("rahilp"),
};

/// Everyone with commits in this repository except bots / AI automation accounts.
pub const MAINTAINERS: &[Person] = &[
    Person {
        name: "Vincenzo Fabiano",
        github: Some("FaberVi"),
    },
    Person {
        name: "Aneesh Grover",
        github: Some("Aneesh-382005"),
    },
    Person {
        name: "Mike Stanley",
        github: Some("mikestanley00"),
    },
    Person {
        name: "Mochammad Fadhlan Al-Ghiffari",
        github: Some("MFA-G"),
    },
    Person {
        name: "Phillip Smith",
        github: Some("phillipadsmith"),
    },
    Person {
        name: "Robert Brandin",
        github: Some("tumes"),
    },
    Person {
        name: "oudouusa",
        github: Some("oudouusa"),
    },
    Person {
        name: "Alan Shan",
        github: Some("AlanVane"),
    },
    Person {
        name: "vchaindz",
        github: Some("vchaindz"),
    },
    Person {
        name: "wtfashwin",
        github: Some("wtfashwin"),
    },
    Person {
        name: "therealfreddied",
        github: Some("therealfreddied"),
    },
    Person {
        name: "retinapeg",
        github: Some("retinapeg"),
    },
    Person {
        name: "luxiaoyu070",
        github: Some("luxiaoyu070"),
    },
];

fn line(person: &Person) -> String {
    match person.github {
        Some(handle) => format!("{} (@{handle})", person.name),
        None => person.name.to_string(),
    }
}

/// macOS About panel — multiline credits field.
pub fn credits_text(locale: Locale) -> String {
    let mut out = format!(
        "{}\n\n{}\n",
        i18n::t_fmt(locale, Key::CreditsMadeBy, &[("maker", MAKER)]),
        i18n::t_fmt(
            locale,
            Key::CreditsGrewFrom,
            &[("project", "Second Brain"), ("creator", &line(&CREATOR))],
        ),
    );
    for person in MAINTAINERS {
        out.push_str(&format!("• {}\n", line(person)));
    }
    out.trim_end().to_string()
}

/// Windows / Linux About: author list (maker, creator, then contributors).
pub fn author_names() -> Vec<String> {
    let mut names = vec![MAKER.to_string(), line(&CREATOR)];
    names.extend(MAINTAINERS.iter().map(line));
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credits_include_creator_and_maintainers() {
        let text = credits_text(Locale::En);
        assert!(text.contains("Rahil Pirani"));
        assert!(text.contains("Vincenzo Fabiano"));
        assert!(text.starts_with("Brain Locker is made by HodyLabs."));
        assert!(text.contains("developed from Second Brain, the open source project by Rahil Pirani"));
        assert!(!text.contains("brainlocker.dev"), "there is no website yet");
        assert!(!text.contains("dependabot"));
        assert!(!text.contains("bot]"));
    }

    #[test]
    fn credits_localized_in_italian() {
        let text = credits_text(Locale::It);
        assert!(text.starts_with("Brain Locker è un prodotto di HodyLabs."));
        assert!(text.contains("È nato da Second Brain, il progetto open source di Rahil Pirani"));
    }

    #[test]
    fn authors_list_starts_with_the_maker_then_the_creator() {
        let authors = author_names();
        assert_eq!(authors[0], "HodyLabs");
        assert!(authors[1].contains("Rahil"));
        assert_eq!(authors.len(), 2 + MAINTAINERS.len());
    }
}
