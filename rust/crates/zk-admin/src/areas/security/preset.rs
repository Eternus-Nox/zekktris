//! Words to begin with. Node has the same (apps/api/src/data/bannedWordsPreset.ts
//! says more about them), and a test sees to it.

/// What is only ever said to hurt somebody.
pub const BLOCKED: &[&str] = &[
    "nigger", "niggers", "nigga", "niggas", "chink", "chinks", "gook", "spic", "spics", "wetback", "wetbacks", "kike", "kikes", "beaner", "beaners", "raghead", "towelhead",
    "faggot", "faggots", "fag", "fags", "dyke", "dykes", "tranny", "trannies", "retard", "retards", "retarded",
];

/// What people say when they are angry. The staff get to know of it.
pub const WATCHED: &[&str] = &[
    "fuck", "fucks", "fucked", "fucker", "fuckers", "fucking", "motherfucker", "motherfuckers", "motherfucking", "shit", "shits", "shitty", "bullshit", "shithead", "dumbass",
    "jackass", "asshole", "assholes", "arsehole", "bastard", "bastards", "bitch", "bitches", "bitchy", "son of a bitch", "goddamn", "goddammit", "piss off", "pissed off", "cock",
    "cocks", "cocksucker", "dick", "dicks", "dickhead", "pussy", "pussies", "cunt", "cunts", "twat", "wank", "wanker", "jerkoff", "jerk off", "blowjob", "blow job", "handjob",
    "hand job", "cum", "jizz", "tits", "titties", "boobs", "dildo", "porn", "porno", "pornography", "slut", "sluts", "slutty", "whore", "whores", "hoe", "hoes", "skank",
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::areas::security::plain;

    /// Without saying which one it is, should one be missing.
    #[test]
    fn are_the_same_in_node() {
        let source = include_str!("../../../../../../apps/api/src/data/bannedWordsPreset.ts");
        for (name, ours) in [("BLOCKED", BLOCKED), ("WATCH", WATCHED)] {
            let list = source.split_once(&format!("{name}_WORDS_PRESET: string[] = [")).unwrap().1.split_once("\n];").unwrap().0;
            let theirs: Vec<&str> = list.split('\'').skip(1).step_by(2).collect();
            assert!(ours == theirs, "{name}");
            assert!(ours.iter().all(|word| plain(word) == *word), "{name}");
        }
    }
}
