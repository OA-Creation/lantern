use super::*;
use crate::ai::grounding::relations::groups::tests::Book;

impl Book {
    fn whose(&self) -> Whose {
        Whose::new(&self.rows, self.spans(), &self.said)
    }
}

/// Somebody's names on one page, each with its sort.
type Names<'a> = Vec<(&'a str, &'a str)>;

/// One page: all names of a person are said to be one's, and have a tie to the
/// names of the others and to a friend of the page.
fn page_of(book: Book, at: i64, people: &[&Names]) -> Book {
    let friend = format!("Xavier{at}");
    let (mut ties, mut lines) = (Vec::new(), Vec::new());
    for (nth, names) in people.iter().enumerate() {
        for (name, sort) in *names {
            ties.push((*name, &*friend));
            let others = people[nth + 1..].iter().flat_map(|other| other.iter());
            ties.extend(others.map(|(other, _)| (*name, *other)));
            let others = names.iter().map(|(other, _)| *other);
            let others: Vec<_> = others.filter(|other| other != name).collect();
            let others = if others.is_empty() {
                "none".into()
            } else {
                others.join(" | ")
            };
            lines.push(format!("{name} = {sort}. {others}"));
        }
    }
    let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
    book.page(at, &ties, &lines)
}

/// Pages from one line: "/" between pages, "+" between people of a page, "g"
/// before a given name and "s" before one that is passed on.
fn read(line: &str) -> Vec<Vec<Names<'_>>> {
    let names = line.split('/').map(|page| page.split('+').map(names));
    names.map(Iterator::collect).collect()
}

fn names(line: &str) -> Names<'_> {
    let sorted = line
        .split(',')
        .map(str::trim)
        .map(|name| match name.split_once(' ') {
            Some(("s", name)) => (name, "shared"),
            Some(("g", name)) => (name, "given"),
            _ => (name, "full"),
        });
    sorted.collect()
}

fn book_of(pages: &[Vec<Names>]) -> Book {
    (1..)
        .zip(pages)
        .fold(Book::default(), |book, (at, people)| {
            page_of(book, at, &people.iter().collect::<Vec<_>>())
        })
}

fn who(whose: &Whose, at: i64, name: &str) -> usize {
    whose.at(at, name).unwrap().0
}

fn orders(of: usize) -> Vec<Vec<usize>> {
    if of == 0 {
        return vec![Vec::new()];
    }
    let shorter = orders(of - 1).into_iter();
    shorter
        .flat_map(|order| {
            (0..of).map(move |at| {
                let mut order = order.clone();
                order.insert(at, of - 1);
                order
            })
        })
        .collect()
}

/// For each page, the first page whose first name is the same person as its own.
#[test]
fn the_same_people_in_every_order_of_the_pages() {
    for (line, wanted) in [
        // One man by all his names, until his father has the title too.
        (
            "g Prince Andréy / g Prince Andréy, s Prince Bolkónski / s Prince Bolkónski",
            "1 1 1",
        ),
        (
            "g Prince Andréy / g Prince Andréy, s Prince Bolkónski / s Prince Bolkónski \
             / Prince Nikoláy Bolkónski, s Prince Bolkónski",
            "1 1 3 4",
        ),
        (
            "s Mr. Gatsby, s Gatsby / Jay Gatsby, s Gatsby / s Gatsby",
            "1 1 1",
        ),
        // A shorter name is no bridge between two people.
        ("George Wilson / George B. Wilson", "1 1"),
        (
            "George Wilson / George B. Wilson / George C. Wilson",
            "1 2 3",
        ),
        (
            "John Dashwood, s Captain / John Smith, s Captain / g John, s Captain",
            "1 2 3",
        ),
        ("王小明, s 老師 / 李小明, s 老師 / g 小明, s 老師", "1 2 3"),
        (
            "George B. Wilson, Mr. George Wilson / George C. Wilson, Mr. George Wilson",
            "1 2",
        ),
        (
            "George C. Moor, Mr. George Moor, Dr. George Moor \
             / George D. Moor, Mr. George Moor, Dr. George Moor",
            "1 2",
        ),
        ("John B. Hale, g John, s Hale / John C. Hale, s Hale", "1 2"),
        (
            "John B. Moor, John Moor, Jack Moor / John C. Moor, Jack Moor",
            "1 2",
        ),
        // Nor is it when a longer name they share says they are one.
        (
            "John B. Moor, John Moor, Mr. Jack Moor / John C. Moor, Mr. Jack Moor",
            "1 2",
        ),
        // The same words, more often: neither is the longer name.
        ("Major Major / Major Major, Major Major Major Major", "1 1"),
        // A pet name is, if a passage says so.
        (
            "Elizabeth Bennet / Lizzy Bennet / Elizabeth Bennet, Lizzy Bennet",
            "1 1 1",
        ),
        // Husband and wife, and she is the same Becky.
        (
            "g Becky + Rawdon Crawley, g Rawdon, s Captain Crawley \
             / Mrs. Rawdon Crawley, g Becky + s Lord Steyne / Rawdon Crawley",
            "1 1 3",
        ),
        (
            "Emma Moor, Mrs. Emma Moor / Mrs. Emma Moor / Emma Moor",
            "1 1 1",
        ),
        // The book outvotes the first page, so who is Mr. Dashwood there?
        (
            "s Mr. Dashwood, John Dashwood / Henry Dashwood, s Mr. Dashwood + John Dashwood",
            "1 2",
        ),
    ] {
        let pages = read(line);
        for order in orders(pages.len()) {
            let mixed: Vec<_> = order.iter().map(|page| pages[*page].clone()).collect();
            let whose = book_of(&mixed).whose();
            let first = pages.iter().enumerate().map(|(page, people)| {
                let at = order.iter().position(|one| *one == page).unwrap();
                who(&whose, at as i64 + 1, people[0][0].0)
            });
            let first: Vec<usize> = first.collect();
            let page_of = |one| first.iter().position(|other| other == one).unwrap() + 1;
            let got: Vec<String> = first.iter().map(|one| page_of(one).to_string()).collect();
            assert_eq!(got.join(" "), wanted, "{line}, {order:?}");
        }
    }
}
