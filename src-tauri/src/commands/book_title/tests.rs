use super::*;

/// A sure first answer that gives each piece the kind at its place.
fn sorted(kinds: &[&str]) -> String {
    let pieces: Vec<_> = kinds
        .iter()
        .enumerate()
        .map(|(index, kind)| json!({ "n": index + 1, "kind": kind }))
        .collect();
    json!({ "called": "", "pieces": pieces, "sure": true }).to_string()
}

fn proposed(title: &str, kinds: &[&str]) -> Option<String> {
    propose(title, &sorted(kinds)).map(|proposal| proposal.title)
}

#[test]
fn removed_pieces_take_only_their_own_brackets_and_separators_with_them() {
    for (old, kinds, new) in [
        ("人类简史：从动物到上帝", "name describes", "人类简史"),
        (
            "【豆瓣9.4高分】活着（余华代表作，畅销2000万册）",
            "praise name praise praise",
            "活着",
        ),
        ("活着（插图，必读）", "name apart praise", "活着（插图）"),
        ("活着（必读，插图）", "name praise apart", "活着（插图）"),
        ("追风筝的人 全球畅销小说", "name praise", "追风筝的人"),
        ("读客经典文库：月亮与六便士", "label name", "月亮与六便士"),
        ("《小王子》：写给大人的童话", "name describes", "小王子"),
        (
            "《红楼梦》导读（必读经典）",
            "name apart praise",
            "《红楼梦》导读",
        ),
        (
            "明朝那些事儿（畅销千万册）第1部",
            "name praise apart",
            "明朝那些事儿 第1部",
        ),
        (
            "冰与火之歌（卷一）：权力的游戏（HBO热播剧原著）",
            "name apart apart praise",
            "冰与火之歌（卷一）：权力的游戏",
        ),
        ("甲——必读——乙", "name praise apart", "甲——乙"),
        ("自私的基因 [英]理查德·道金斯", "name author", "自私的基因"),
        (
            "遥远的救世主（电视剧《天道》原著小说）",
            "name praise",
            "遥远的救世主",
        ),
        ("好好说话-马薇薇", "name author", "好好说话"),
        ("活着_余华_", "name author", "活着"),
        (
            "[Z-Library] Emma - Jane Austen",
            "label name author",
            "Emma",
        ),
        ("Dune (Now a Major Motion Picture)", "name praise", "Dune"),
        (
            "Dune : Bestseller : Messiah",
            "name praise apart",
            "Dune : Messiah",
        ),
    ] {
        let kinds: Vec<&str> = kinds.split(' ').collect();
        assert_eq!(proposed(old, &kinds).as_deref(), Some(new), "{old}");
    }
}

/// Whatever a model picks, the rest stays as it was, in order.
#[test]
fn any_choice_of_pieces_keeps_the_others_whole() {
    for title in [
        "【豆瓣9.4高分】活着（余华代表作，畅销2000万册）",
        "冰与火之歌（卷一）：权力的游戏（HBO热播剧原著）",
        "[Z-Library] Emma: A Novel - Jane Austen",
        "甲】乙（丙：丁]戊——己，，庚（",
        "：（甲）《乙》 - ",
        "某书（精装，全）余华著",
        "活着_余华_",
        "活着——余华——",
        "",
    ] {
        let all = pieces(title);
        for choice in 0u32..1 << all.len() {
            let is_gone = |index: &usize| choice >> index & 1 == 1;
            let gone: Vec<usize> = (0..all.len()).filter(is_gone).collect();
            let Some(new) = without(title, &gone) else {
                continue;
            };
            let kept = (0..all.len()).filter(|index| !is_gone(index));
            let kept: Vec<&str> = kept.map(|index| all[index]).collect();
            assert_eq!(pieces(&new), kept, "{title} without {gone:?}");
            assert!(is_balanced(&new), "{title} -> {new}");
            let loose = |c: char| c.is_whitespace() || LOOSE.contains(c);
            assert!(!new.starts_with(loose) && !new.ends_with(loose), "{new}");
        }
    }
}

#[test]
fn an_unsure_partial_or_unreadable_first_answer_changes_nothing() {
    let old = "河边：一个夏天的故事";
    assert_eq!(
        proposed(old, &["name", "describes"]).as_deref(),
        Some("河边")
    );
    for reply in [
        sorted(&["name", "describes"]).replace("true", "false"),
        sorted(&["name", "describes"]).replace(r#","sure":true"#, ""),
        sorted(&["name", "describes"]).replace(r#""n":2"#, r#""n":3"#),
        sorted(&["name"]),
        sorted(&["name", "describes", "praise"]),
        sorted(&["name", "name"]),
        sorted(&["name", "slogan"]),
        sorted(&["praise", "describes"]),
        sorted(&["apart", "describes"]),
        "河边".into(),
        "} {".into(),
        String::new(),
    ] {
        assert_eq!(propose(old, &reply), None, "{reply}");
    }
    let fenced = format!("```json\n{}\n```", sorted(&["name", "describes"]));
    assert!(propose(old, &fenced).is_some());
    // A number alone names nothing.
    assert_eq!(
        proposed("2001: A Space Odyssey", &["name", "describes"]),
        None
    );
}

#[test]
fn a_volume_or_an_edition_is_never_removed() {
    for title in [
        "三体（第二部）",
        "平凡的世界（全三册）",
        "白鹿原 上",
        "静静的顿河：下册",
        "静静的顿河（卷上）",
        "冰与火之歌：卷一",
        "算法导论（原书第3版）",
        "围城（修订版）",
        "围城（全新修订版权威译本）",
        "鬼吹灯（二）",
        "鬼吹灯（Ⅱ）",
        "鬼吹灯（２）",
        "某某传说：勇者归来 2",
        "Dune: Part Two",
        "Foundation (Vol.2)",
        "Clean Code: Second Edition",
        "Henry VI: Part II",
        "Kiss Her Goodbye (Hard Case Crime #8)",
    ] {
        let last = pieces(title).pop().unwrap();
        assert!(is_numbered(last), "{title}");
        let mut kinds = vec!["name"; pieces(title).len()];
        *kinds.last_mut().unwrap() = "describes";
        assert_eq!(proposed(title, &kinds), None, "{title}");
    }
    for praise in [
        "豆瓣9.5",
        "畅销2000万册",
        "作家出版社",
        "The No. 1 Bestseller",
    ] {
        assert!(!is_numbered(praise), "{praise}");
    }
}

#[test]
fn the_second_answer_must_clear_every_removed_piece() {
    let title = "活着（余华代表作，畅销2000万册）";
    let proposal = propose(title, &sorted(&["name", "praise", "praise"])).unwrap();
    assert_eq!(proposal.removed, ["余华代表作", "畅销2000万册"]);
    let yes = r#"{"others":[],"answers":[{"n":1,"apart":false},{"n":2,"apart":false}]}"#;
    assert!(confirms(&proposal, yes));
    for reply in [
        yes.replace(r#""n":2,"apart":false"#, r#""n":2,"apart":true"#),
        yes.replace(r#",{"n":2,"apart":false}"#, ""),
        yes.replace(r#""n":2"#, r#""n":1"#),
        yes.replace(r#""n":2,"apart":false"#, r#""n":2"#),
        r#"{"answers":[]}"#.into(),
        "false".into(),
        String::new(),
    ] {
        assert!(!confirms(&proposal, &reply), "{reply}");
    }
}

#[test]
fn a_title_with_nothing_to_lose_is_one_piece() {
    for title in [
        "Eat, Pray, Love",
        "Spider-Man",
        "Catch-22",
        "3:10 to Yuma",
        "福尔摩斯·血字的研究",
    ] {
        assert_eq!(pieces(title), [title]);
    }
    assert_eq!(pieces("长安十二时辰（上）电视剧原著").len(), 3);
    assert_eq!(unwrapped("《宿命》"), Some("宿命"));
    assert_eq!(unwrapped("《红楼梦》与《金瓶梅》"), None);
}
