use super::*;

/// A sure reply that names just what it took out of `old`.
fn sure(old: &str, title: &str, kind: &str) -> String {
    let kept = pieces(title);
    let removed: Vec<_> = pieces(old)
        .into_iter()
        .filter(|piece| !kept.contains(piece))
        .map(|piece| serde_json::json!({ "text": piece, "kind": kind }))
        .collect();
    serde_json::json!({ "removed": removed, "title": title, "sure": true }).to_string()
}

#[test]
fn whole_extra_pieces_are_removed() {
    for (old, new, kind) in [
        ("人类简史：从动物到上帝", "人类简史", "tagline"),
        ("【豆瓣9.5高分】活着", "活着", "promo"),
        ("活着（余华代表作，畅销2000万册）", "活着", "promo"),
        ("追风筝的人 全球畅销小说", "追风筝的人", "promo"),
        ("读客经典文库：1984", "1984", "source"),
        ("活着（作家出版社）", "活着", "source"),
        ("《小王子》：写给大人的童话", "小王子", "tagline"),
        (
            "三体（第二部）【雨果奖获奖作品】",
            "三体（第二部）",
            "promo",
        ),
        (
            "明朝那些事儿（畅销千万册）第1部",
            "明朝那些事儿 第1部",
            "promo",
        ),
        (
            "Atomic Habits: An Easy & Proven Way",
            "Atomic Habits",
            "tagline",
        ),
        ("Dune (Now a Major Motion Picture)", "Dune", "promo"),
        ("The Martian: A Novel", "The Martian", "tagline"),
        ("Dune: The No. 1 Bestseller", "Dune", "promo"),
        ("[Z-Library] Emma - Jane Austen", "Emma", "source"),
    ] {
        assert_eq!(
            accept(old, "Jane Austen", &sure(old, new, kind)).as_deref(),
            Some(new),
            "{old}"
        );
    }
    let fenced = format!("```json\n{}\n```", sure("活着【必读】", "活着", "promo"));
    assert_eq!(
        accept("活着【必读】", "Jane Austen", &fenced).as_deref(),
        Some("活着")
    );
}

#[test]
fn an_unsure_or_unreadable_reply_changes_nothing() {
    let old = "河边：一个夏天的故事";
    for reply in [
        r#"{"title":"河边","sure":false,"removed":[{"text":"一个夏天的故事","kind":"tagline"}]}"#,
        r#"{"title":"河边","removed":[{"text":"一个夏天的故事","kind":"tagline"}]}"#,
        r#"{"title":"河边","sure":true,"removed":[]}"#,
        r#"{"title":"河边","sure":true,"removed":[{"text":"一个夏天的故事","kind":"keep"}]}"#,
        r#"{"title":"","sure":true,"removed":[{"text":"一个夏天的故事","kind":"promo"}]}"#,
        "河边",
        "} {",
        "",
    ] {
        assert_eq!(accept(old, "Jane Austen", reply), None, "{reply}");
    }
    assert_eq!(accept(old, "Jane Austen", &sure(old, old, "promo")), None);
}

#[test]
fn a_title_that_is_not_just_the_old_one_with_pieces_gone_is_refused() {
    for (old, new) in [
        ("Sapiens: A Brief History", "人类简史"),
        ("The Subtle Art of Living: A Guide", "The Subtle Art"),
        ("活着（必读）", "活"),
        ("挪威的森林：村上春树", "村上春树挪威的森林"),
        ("乔布斯传（必读）", "史蒂夫·乔布斯传"),
        ("atomic habits: a guide", "Atomic Habits"),
        ("《红楼梦》导读", "红楼梦导读"),
        ("《红楼梦》导读（必读经典）", "红楼梦 导读"),
        (
            "冰与火之歌（卷一）：权力的游戏（热播剧原著）",
            "冰与火之歌 卷一 权力的游戏",
        ),
        ("活着（必读）", "活着（"),
        ("活着：必读", "活着："),
    ] {
        assert_eq!(
            accept(old, "Jane Austen", &sure(old, new, "tagline")),
            None,
            "{old} -> {new}"
        );
    }
}

#[test]
fn what_tells_books_apart_is_never_removed() {
    for (old, new) in [
        ("三体（第二部）", "三体"),
        ("平凡的世界（全三册）", "平凡的世界"),
        ("白鹿原 上", "白鹿原"),
        ("静静的顿河：下册", "静静的顿河"),
        ("冰与火之歌：卷一", "冰与火之歌"),
        ("算法导论（原书第3版）", "算法导论"),
        ("小王子（中英双语）", "小王子"),
        ("围城：珍藏本", "围城"),
        ("某某传说：勇者归来 2", "某某传说"),
        ("Dune: Part Two", "Dune"),
        ("Foundation (Book 3)", "Foundation"),
        ("Emma (Annotated)", "Emma"),
        ("Clean Code: Second Edition", "Clean Code"),
        ("Henry VI: Part II", "Henry VI"),
        ("2001: A Space Odyssey", "2001"),
        ("鬼吹灯（二）", "鬼吹灯"),
        ("飘（上下）", "飘"),
        ("战争与和平（上半部）", "战争与和平"),
        ("红楼梦（无删减）", "红楼梦"),
        ("红楼梦（第一、二部）", "红楼梦"),
        ("紅樓夢（第二冊）", "紅樓夢"),
        ("哈利·波特（全套）", "哈利·波特"),
        ("小王子（西班牙语）", "小王子"),
        ("Emma (Large Print)", "Emma"),
        ("霸王别姬（电影剧本）", "霸王别姬"),
        ("沉默的大多数：经典杂文精选", "沉默的大多数"),
        ("Dune: The Movie Script", "Dune"),
        ("Alice Munro: Prize Stories", "Alice Munro"),
        ("A Game of Thrones: The Graphic Novel", "A Game of Thrones"),
        ("Samuel Beckett: Three Novels", "Samuel Beckett"),
        ("Dune: The Complete Series", "Dune"),
        ("The Cursed Child: Parts One and Two", "The Cursed Child"),
        ("鬼吹灯（Ⅱ）", "鬼吹灯"),
        ("鬼吹灯（２）", "鬼吹灯"),
        ("静静的顿河（卷上）", "静静的顿河"),
        ("射雕英雄传：续集", "射雕英雄传"),
        ("论语（汉英对照）", "论语"),
        ("本草纲目（增补本）", "本草纲目"),
        ("经济学原理（2019年版）", "经济学原理"),
        ("围城（新版）", "围城"),
        ("Foundation (Vol.2)", "Foundation"),
        ("Foundation: No.3", "Foundation"),
        ("Foundation (Box Set)", "Foundation"),
        ("Clean Code (2nd ed)", "Clean Code"),
        ("Emma (Spanish)", "Emma"),
        ("地球往事（三部曲）", "地球往事"),
        ("小王子（日语版）", "小王子"),
        ("围城（精装版）", "围城"),
    ] {
        assert_eq!(
            accept(old, "Jane Austen", &sure(old, new, "tagline")),
            None,
            "{old}"
        );
    }
}

#[test]
fn a_reply_that_disagrees_with_itself_is_refused() {
    let old = "冰与火之歌：权力的游戏（HBO热播剧原著）";
    let reply = |title: &str| {
        format!(
            r#"{{"removed":[{{"text":"（HBO热播剧原著）","kind":"promo"}}],"title":"{title}","sure":true}}"#
        )
    };
    assert_eq!(accept(old, "Jane Austen", &reply("冰与火之歌")), None);
    let extra = reply("冰与火之歌：权力的游戏").replace("（HBO", "权力的游戏（HBO");
    assert_eq!(accept(old, "", &extra), None);
    let kept = "冰与火之歌：权力的游戏";
    assert_eq!(
        accept(old, "Jane Austen", &reply(kept)).as_deref(),
        Some(kept)
    );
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
        assert_eq!(pieces(title).len(), 1, "{title}");
    }
    assert_eq!(unwrapped("《宿命》"), Some("宿命"));
    assert_eq!(unwrapped("《红楼梦》与《金瓶梅》"), None);
    assert_eq!(unwrapped("《红楼梦》导读"), None);
}
